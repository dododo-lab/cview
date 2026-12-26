//! 썸네일·아바타 디스크 캐시 — 이미지 바이트는 파일(blob)로, 목록은 SQLite 색인으로 둔다.
//!
//! - 키: URL 의 SHA-256(16진). 같은 URL 은 한 파일.
//! - 신선도는 종류([`ImageKind`])마다 다르다: 라이브 썸네일은 CDN 이 `max-age=5`·ETag 없음이라 짧게,
//!   아바타·포스터는 길게. 오래돼도 지우지 않고 돌려준다 — 화면엔 바로 보이고 새로 받기는 호출자 몫(stale-while-revalidate).
//! - 크기 상한을 넘으면 가장 오래 안 쓴 것부터 지운다(LRU).
//! - 쿠키·토큰은 담지 않는다: 저장하는 것은 URL·형식·검증 헤더(ETag/Last-Modified)·바이트뿐이다.
//!
//! 이 모듈은 받기를 하지 않는다(네트워크는 앱 쪽 `image_service`).

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};

/// 이미지 종류 — 신선도(TTL)가 다르다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    /// 방송 중 썸네일(같은 URL 이 계속 바뀐다).
    Live,
    /// 채널·사용자 아바타.
    Avatar,
    /// 카테고리 포스터·다시보기·클립 썸네일 등 잘 안 바뀌는 그림.
    Static,
}

impl ImageKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ImageKind::Live => "live",
            ImageKind::Avatar => "avatar",
            ImageKind::Static => "static",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "live" | "hero" => ImageKind::Live,
            "avatar" | "avatar-lg" | "avatar-sm" => ImageKind::Avatar,
            _ => ImageKind::Static,
        }
    }

    /// 이만큼 지나면 다시 받아 바꾼다(그 사이엔 받지 않고 그대로 쓴다).
    pub fn ttl_ms(self) -> i64 {
        match self {
            ImageKind::Live => 45_000,
            ImageKind::Avatar | ImageKind::Static => 7 * 24 * 3_600_000,
        }
    }
}

/// 캐시된 이미지 한 장.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedImage {
    pub bytes: Vec<u8>,
    pub content_type: String,
    pub kind: ImageKind,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    /// 마지막으로 서버에서 받은(또는 304 로 확인한) 시각, 유닉스 ms.
    pub fetched_at: i64,
}

impl CachedImage {
    /// 40차(core C05): 벽시계가 뒤로 가 받은 시각이 미래면(나이 음수) 신선하지 않다 — 예전엔 되돌아간 만큼 라이브 썸네일
    /// 재검증을 건너뛰었다. 다시 확인(304)하면 받은 시각이 지금으로 바로잡힌다.
    pub fn is_fresh(&self, now_ms: i64) -> bool {
        (0..self.kind.ttl_ms()).contains(&(now_ms - self.fetched_at))
    }
}

/// 넣을 때의 메타데이터.
#[derive(Debug, Clone, Default)]
pub struct ImageMeta {
    pub content_type: String,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    /// 원본에서 받은 시각(ms) — 넣는 때와 다르면(다른 기기가 받아 둔 이미지) 적는다. 신선도는 이 시각으로, 퇴출 순서는
    /// 넣은 때로 센다. 예전엔 둘을 같은 값으로 적어, 방금 받은 며칠 지난 아바타가 캐시에서 가장 먼저 지워졌다.
    pub fetched_at: Option<i64>,
}

/// 캐시 상태(설정 화면 표시용).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheStats {
    pub entries: u64,
    pub bytes: u64,
    pub cap_bytes: u64,
}

#[derive(Debug, thiserror::Error)]
pub enum ImageCacheError {
    #[error("이미지 캐시 데이터베이스 오류: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("이미지 캐시 파일 오류: {0}")]
    Io(#[from] std::io::Error),
}

pub type CacheResult<T> = std::result::Result<T, ImageCacheError>;

/// 기본 크기 상한 256MB.
pub const DEFAULT_CAP_BYTES: u64 = 256 * 1024 * 1024;
/// 한 장의 상한 — 이보다 크면 담지 않는다(잘못된 응답이 캐시를 다 밀어내지 않게).
pub const MAX_ENTRY_BYTES: usize = 8 * 1024 * 1024;
/// 마지막 사용 시각을 다시 쓰는 최소 간격 — 화면마다 같은 썸네일을 읽을 때 매번 커밋하지 않는다.
/// 오래 안 쓴 순서(LRU)는 이 정도 단위로만 정확하면 된다.
pub const ACCESS_TOUCH_INTERVAL_MS: i64 = 60_000;

/// 임시 파일 이름 일련번호 — 같은 프로세스에서 같은 주소를 동시에 넣어도 파일이 겹치지 않게.
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

pub struct ImageCache {
    dir: PathBuf,
    db: Mutex<Connection>,
    cap_bytes: u64,
    /// 색인에 기록된 크기 합 — 넣을 때마다 표 전체를 더하지 않게 메모리에 둔다(`db` 잠금 안에서만 바꾼다).
    total_bytes: AtomicU64,
    /// 테스트 전용 — 색인을 읽고 잠금을 놓은 직후(파일을 읽기 전)에 부른다. 그 틈의 교체를 흉내 낸다.
    #[cfg(test)]
    after_index_read: Mutex<Option<IndexReadHook>>,
}

/// 테스트 전용 훅의 형태.
#[cfg(test)]
type IndexReadHook = Box<dyn Fn(&ImageCache) + Send>;

/// 색인 한 행에서 응답의 정체를 가리는 값 — 종류·형식·ETag·Last-Modified·받은 시각(ms)·크기.
type RowIdentity = (String, String, Option<String>, Option<String>, i64, i64);

impl ImageCache {
    /// `dir` 아래에 `index.sqlite` 와 `blobs/` 를 둔다. 색인을 열지 못하면(손상) 새로 만든다.
    pub fn open(dir: &Path, cap_bytes: u64) -> CacheResult<Self> {
        fs::create_dir_all(dir.join("blobs"))?;
        let path = dir.join("index.sqlite");
        // 머리말·스키마는 멀쩡해도 표 페이지가 깨졌으면 합계를 셀 때에야 드러난다 — 그것도 손상으로 본다.
        let (db, total) = match Self::open_db(&path).and_then(|db| {
            let total = Self::sum_sizes(&db)?;
            Ok((db, total))
        }) {
            Ok(v) => v,
            Err(e) => {
                // 색인은 다시 만들 수 있다 — 손상이면 지우고(파일도 함께) 새로 시작한다. 남은 -wal·-shm 이
                // 새 빈 파일에 다시 적용되면 또 열지 못해 매번 디스크 캐시 없이 돌게 되므로 함께 지운다.
                tracing::warn!("이미지 캐시 색인을 새로 만듭니다: {e}");
                for suffix in ["", "-wal", "-shm"] {
                    let mut p = path.clone().into_os_string();
                    p.push(suffix);
                    let _ = fs::remove_file(PathBuf::from(p));
                }
                let _ = fs::remove_dir_all(dir.join("blobs"));
                fs::create_dir_all(dir.join("blobs"))?;
                let db = Self::open_db(&path)?;
                let total = Self::sum_sizes(&db)?;
                (db, total)
            }
        };
        Ok(Self {
            dir: dir.to_path_buf(),
            db: Mutex::new(db),
            cap_bytes: cap_bytes.max(1),
            total_bytes: AtomicU64::new(total.max(0) as u64),
            #[cfg(test)]
            after_index_read: Mutex::new(None),
        })
    }

    fn sum_sizes(db: &Connection) -> CacheResult<i64> {
        Ok(
            db.query_row("SELECT COALESCE(SUM(size), 0) FROM images", [], |r| {
                r.get(0)
            })?,
        )
    }

    fn open_db(path: &Path) -> CacheResult<Connection> {
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA busy_timeout=5000;
             PRAGMA journal_size_limit=2097152;
             PRAGMA cache_size=-512;
             CREATE TABLE IF NOT EXISTS images (
                key TEXT PRIMARY KEY,
                url TEXT NOT NULL,
                kind TEXT NOT NULL,
                content_type TEXT NOT NULL,
                etag TEXT,
                last_modified TEXT,
                size INTEGER NOT NULL,
                fetched_at INTEGER NOT NULL,
                last_access INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS images_last_access ON images(last_access);",
        )?;
        Ok(db)
    }

    /// 메모리 압박 때 — 색인 DB 의 페이지 캐시를 놓는다. 색인은 작아 기본 페이지 캐시(2 MiB)를 512 KiB 로 줄여 두었다.
    pub fn release_memory(&self) {
        let _ = self.lock().execute_batch("PRAGMA shrink_memory;");
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn key(url: &str) -> String {
        // 바이트마다 `format!` 으로 작은 문자열을 만들면 주소 하나에 할당이 33번 든다 — 표로 한 번에 채운다.
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let digest = Sha256::digest(url.as_bytes());
        let mut out = String::with_capacity(digest.len() * 2);
        for b in digest.iter() {
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
        out
    }

    fn blob_path(&self, key: &str) -> PathBuf {
        // 한 폴더에 수만 개가 몰리지 않게 앞 두 글자로 나눈다.
        self.dir.join("blobs").join(&key[..2]).join(key)
    }

    /// 캐시된 이미지(오래됐어도 돌려준다). 마지막 사용 시각은 [`ACCESS_TOUCH_INTERVAL_MS`] 넘게 지났을 때만
    /// 갱신한다. 파일이 없어졌으면 색인도 지운다.
    pub fn get(&self, url: &str, now_ms: i64) -> CacheResult<Option<CachedImage>> {
        let key = Self::key(url);
        let row = {
            let db = self.lock();
            // 화면마다 수십 번 부르는 문장이라 준비한 문장을 연결에 두고 다시 쓴다.

            db.prepare_cached(
                "SELECT kind, content_type, etag, last_modified, fetched_at, last_access, size FROM images WHERE key = ?1",
            )?
            .query_row(
                params![key],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, i64>(6)?,
                    ))
                },
            )
            .optional()?
        };
        let Some((kind, content_type, etag, last_modified, fetched_at, last_access, size)) = row
        else {
            return Ok(None);
        };
        #[cfg(test)]
        if let Some(hook) = self
            .after_index_read
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            hook(self);
        }
        let path = self.blob_path(&key);
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            // 파일 핸들이 모자라거나(EMFILE) 권한 같은 일시 오류면 색인을 남긴다 — 지우면 파일은 디스크에
            // 남은 채 합계·상한에서 빠져 정리되지 않는다. 파일이 정말 없을 때만 색인을 지운다.
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => {
                let db = self.lock();
                // 39차(core B01): 잠금을 놓은 사이 같은 주소를 새로 넣었으면(넣기는 파일 교체와 색인 기록을 이 잠금 안에서
                // 한다) 파일이 다시 있다 — 그 새 색인을 지우지 않는다. 지울 때도 읽은 행 그대로일 때만 지우고, 실제로 지운
                // 행의 크기를 합계에서 뺀다. 예전엔 키만으로 지워 새 파일이 색인 없이 남고 합계가 어긋났다.
                if !path.exists()
                    && db.execute(
                        "DELETE FROM images WHERE key = ?1 AND fetched_at = ?2 AND size = ?3",
                        params![key, fetched_at, size],
                    )? > 0
                {
                    self.sub_total(size);
                }
                return Ok(None);
            }
        };
        // 39차(core B01): 잠금을 놓은 사이 같은 주소의 파일이 바뀌었으면(크기가 다르다) 읽은 색인(형식·ETag)과 파일이
        // 다른 응답이다 — 섞어 내주지 않고 없는 것으로 본다(호출자가 새로 받는다). 예전엔 새 이미지에 이전 ETag 를 붙였다.
        if bytes.len() as i64 != size {
            return Ok(None);
        }
        // 39차(PR #217 검토): 파일을 읽은 뒤 잠금 아래에서 색인 행이 처음 읽은 그대로인지 다시 본다. 넣기는 파일 교체와
        // 색인 기록을 같은 잠금 안에서 하므로, 행이 그대로면 읽은 파일도 그 행의 응답이다 — 같은 길이의 다른 응답으로
        // 바뀌었어도(위 크기 비교로는 못 가린다) 이전 ETag·형식·수명을 붙여 내주지 않는다. 바뀌었으면 없는 것으로 본다.
        // 디스크 읽기를 잠금 밖에 둔 채 색인 조회 한 번(주키)만 더 한다.
        let identity: RowIdentity = (kind, content_type, etag, last_modified, fetched_at, size);
        {
            let db = self.lock();
            let now: Option<RowIdentity> = db
                .prepare_cached(
                    "SELECT kind, content_type, etag, last_modified, fetched_at, size FROM images WHERE key = ?1",
                )?
                .query_row(params![key], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                })
                .optional()?;
            if now.as_ref() != Some(&identity) {
                return Ok(None);
            }
            if now_ms.saturating_sub(last_access) >= ACCESS_TOUCH_INTERVAL_MS {
                db.prepare_cached("UPDATE images SET last_access = ?2 WHERE key = ?1")?
                    .execute(params![key, now_ms])?;
            }
        }
        let (kind, content_type, etag, last_modified, fetched_at, _) = identity;
        Ok(Some(CachedImage {
            bytes,
            content_type,
            kind: ImageKind::parse(&kind),
            etag,
            last_modified,
            fetched_at,
        }))
    }

    /// 넣거나 바꾼다. 파일은 임시 이름으로 쓴 뒤 옮겨, 읽는 쪽이 반쯤 쓴 파일을 보지 않게 한다.
    /// 상한을 넘으면 오래 안 쓴 것부터 지운다.
    pub fn put(
        &self,
        url: &str,
        kind: ImageKind,
        meta: &ImageMeta,
        bytes: &[u8],
        now_ms: i64,
    ) -> CacheResult<()> {
        self.put_unless(url, kind, meta, bytes, now_ms, || false)
    }

    /// [`Self::put`] 과 같되, 색인 잠금을 잡은 뒤 `cancelled()` 가 참이면 넣지 않는다(임시 파일은 지운다). 캐시 비우기
    /// 전에 시작한 쓰기가 비운 뒤에 커밋되지 않게 한다 — 호출자는 비우기 세대를 올린 뒤 [`Self::clear`] 를 부른다.
    pub fn put_unless(
        &self,
        url: &str,
        kind: ImageKind,
        meta: &ImageMeta,
        bytes: &[u8],
        now_ms: i64,
        cancelled: impl FnOnce() -> bool,
    ) -> CacheResult<()> {
        if bytes.is_empty() || bytes.len() > MAX_ENTRY_BYTES {
            return Ok(());
        }
        let key = Self::key(url);
        let path = self.blob_path(&key);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_extension(format!("tmp{}-{seq}", std::process::id()));
        // 쓰다 실패하면(디스크 가득 등) 반쯤 쓴 임시 파일을 지운다 — 합계·상한에 안 잡혀 영영 남는다.
        if let Err(e) = fs::File::create(&tmp).and_then(|mut f| f.write_all(bytes)) {
            let _ = fs::remove_file(&tmp);
            return Err(e.into());
        }
        // 파일 교체와 색인 기록을 한 잠금 안에서 한다. 밖에서 옮기면 같은 주소를 동시에 넣을 때 파일과 색인
        // (크기·ETag)이 서로 다른 응답을 가리키거나, 퇴출이 막 옮긴 새 파일을 지울 수 있다.
        let db = self.lock();
        if cancelled() {
            let _ = fs::remove_file(&tmp);
            return Ok(());
        }
        if let Err(e) = fs::rename(&tmp, &path) {
            let _ = fs::remove_file(&tmp);
            return Err(e.into());
        }
        let old: Option<i64> = db
            .prepare_cached("SELECT size FROM images WHERE key = ?1")?
            .query_row(params![key], |r| r.get(0))
            .optional()?;
        db.prepare_cached(
            "INSERT INTO images (key, url, kind, content_type, etag, last_modified, size, fetched_at, last_access)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(key) DO UPDATE SET kind = ?3, content_type = ?4, etag = ?5, last_modified = ?6,
               size = ?7, fetched_at = ?8, last_access = ?9",
        )?
        .execute(params![
                key,
                url,
                kind.as_str(),
                meta.content_type,
                meta.etag,
                meta.last_modified,
                bytes.len() as i64,
                meta.fetched_at.unwrap_or(now_ms),
                now_ms
            ],
        )?;
        self.sub_total(old.unwrap_or(0));
        self.total_bytes
            .fetch_add(bytes.len() as u64, Ordering::Relaxed);
        self.evict_to_cap(db)?;
        Ok(())
    }

    /// 서버가 304(바뀌지 않음)로 답했다 — 받은 시각만 새로 한다.
    pub fn mark_fresh(&self, url: &str, now_ms: i64) -> CacheResult<()> {
        self.lock()
            .prepare_cached("UPDATE images SET fetched_at = ?2, last_access = ?2 WHERE key = ?1")?
            .execute(params![Self::key(url), now_ms])?;
        Ok(())
    }

    pub fn stats(&self) -> CacheResult<CacheStats> {
        let (entries, bytes) = self.lock().query_row(
            "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM images",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )?;
        Ok(CacheStats {
            entries: entries.max(0) as u64,
            bytes: bytes.max(0) as u64,
            cap_bytes: self.cap_bytes,
        })
    }

    /// 전부 지운다(설정의 "썸네일 캐시 비우기").
    pub fn clear(&self) -> CacheResult<()> {
        let db = self.lock();
        db.execute("DELETE FROM images", [])?;
        self.total_bytes.store(0, Ordering::Relaxed);
        drop(db);
        let blobs = self.dir.join("blobs");
        let _ = fs::remove_dir_all(&blobs);
        fs::create_dir_all(&blobs)?;
        Ok(())
    }

    /// 합계를 줄인다. 호출자는 `db` 잠금을 쥐고 있어야 한다(합계는 그 잠금 안에서만 바뀐다).
    fn sub_total(&self, size: i64) {
        let t = self.total_bytes.load(Ordering::Relaxed);
        self.total_bytes
            .store(t.saturating_sub(size.max(0) as u64), Ordering::Relaxed);
    }

    /// 상한을 넘었으면 오래 안 쓴 것부터 상한의 90% 까지 지운다. 색인 삭제는 한 트랜잭션으로 묶는다.
    fn evict_to_cap(&self, mut db: std::sync::MutexGuard<'_, Connection>) -> CacheResult<()> {
        let total = self.total_bytes.load(Ordering::Relaxed);
        if total <= self.cap_bytes {
            return Ok(());
        }
        // 상한의 90% 까지 줄여 넣을 때마다 지우지 않게 한다.
        let target = self.cap_bytes / 10 * 9;
        let mut excess = total.saturating_sub(target) as i64;
        let victims: Vec<(String, i64)> = {
            let mut stmt = db.prepare("SELECT key, size FROM images ORDER BY last_access ASC")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            let mut out = Vec::new();
            for row in rows {
                let (key, size) = row?;
                if excess <= 0 {
                    break;
                }
                excess -= size;
                out.push((key, size));
            }
            out
        };
        let tx = db.transaction()?;
        {
            let mut del = tx.prepare("DELETE FROM images WHERE key = ?1")?;
            for (key, _) in &victims {
                del.execute(params![key])?;
            }
        }
        tx.commit()?;
        for (_, size) in &victims {
            self.sub_total(*size);
        }
        // 파일도 잠금 안에서 지운다 — 잠금을 놓은 뒤 지우면 그 사이 같은 주소를 다시 넣은 새 파일이 지워져
        // 색인만 남는다.
        for (key, _) in &victims {
            let _ = fs::remove_file(self.blob_path(key));
        }
        drop(db);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta() -> ImageMeta {
        ImageMeta {
            content_type: "image/jpeg".into(),
            etag: None,
            last_modified: None,
            fetched_at: None,
        }
    }

    /// 40차(core C05 · 감사 0338-C02): 받은 시각이 미래(시계 역행)인 라이브 썸네일은 신선하지 않다 — 재검증한다.
    #[test]
    fn pass40_c05_future_fetch_time_is_not_fresh() {
        let img = |kind, fetched_at| CachedImage {
            bytes: Vec::new(),
            content_type: String::new(),
            kind,
            etag: None,
            last_modified: None,
            fetched_at,
        };
        assert!(img(ImageKind::Live, 1_000).is_fresh(10_000));
        assert!(!img(ImageKind::Live, 1_000).is_fresh(46_000));
        assert!(
            !img(ImageKind::Live, 3_600_000).is_fresh(0),
            "시계가 한 시간 되돌아간 동안 재검증을 건너뛰었다"
        );
    }

    #[test]
    fn put_then_get_round_trips_and_survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        {
            let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
            let m = ImageMeta {
                content_type: "image/png".into(),
                etag: Some("\"e1\"".into()),
                last_modified: None,
                fetched_at: None,
            };
            c.put("https://a/1.png", ImageKind::Avatar, &m, b"abc", 1_000)
                .unwrap();
        }
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        let got = c.get("https://a/1.png", 2_000).unwrap().unwrap();
        assert_eq!(got.bytes, b"abc");
        assert_eq!(got.content_type, "image/png");
        assert_eq!(got.kind, ImageKind::Avatar);
        assert_eq!(got.etag.as_deref(), Some("\"e1\""));
        assert_eq!(c.stats().unwrap().entries, 1);
        assert!(c.get("https://a/other.png", 2_000).unwrap().is_none());
    }

    #[test]
    fn freshness_follows_kind_and_mark_fresh() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put("https://l/t.jpg", ImageKind::Live, &meta(), b"x", 0)
            .unwrap();
        c.put("https://a/p.png", ImageKind::Avatar, &meta(), b"y", 0)
            .unwrap();
        let live = c.get("https://l/t.jpg", 44_000).unwrap().unwrap();
        assert!(live.is_fresh(44_000));
        assert!(!live.is_fresh(46_000), "라이브는 45초면 오래된 것");
        let avatar = c.get("https://a/p.png", 46_000).unwrap().unwrap();
        assert!(avatar.is_fresh(6 * 24 * 3_600_000));
        assert!(!avatar.is_fresh(8 * 24 * 3_600_000));
        c.mark_fresh("https://l/t.jpg", 100_000).unwrap();
        assert!(
            c.get("https://l/t.jpg", 120_000)
                .unwrap()
                .unwrap()
                .is_fresh(120_000)
        );
    }

    #[test]
    fn evicts_least_recently_used_over_cap() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), 1_000).unwrap();
        let blob = vec![7u8; 300];
        let t = |n: i64| n * ACCESS_TOUCH_INTERVAL_MS;
        c.put("u1", ImageKind::Static, &meta(), &blob, t(1))
            .unwrap();
        c.put("u2", ImageKind::Static, &meta(), &blob, t(2))
            .unwrap();
        c.put("u3", ImageKind::Static, &meta(), &blob, t(3))
            .unwrap();
        // u1 을 최근에 썼다 → 넘치면 u2 가 먼저 나간다.
        assert!(c.get("u1", t(4)).unwrap().is_some());
        c.put("u4", ImageKind::Static, &meta(), &blob, t(5))
            .unwrap();
        let s = c.stats().unwrap();
        assert!(s.bytes <= 1_000, "상한 안: {}", s.bytes);
        assert_eq!(
            c.total_bytes.load(Ordering::Relaxed),
            s.bytes,
            "메모리 합계 = 색인 합계"
        );
        assert!(
            c.get("u2", t(6)).unwrap().is_none(),
            "가장 오래 안 쓴 것이 나간다"
        );
        assert!(c.get("u1", t(6)).unwrap().is_some());
        assert!(c.get("u4", t(6)).unwrap().is_some());
    }

    /// 다른 기기가 며칠 전에 받아 둔 이미지를 지금 넣으면 — 신선도는 원본에서 받은 때로, 퇴출 순서는 넣은 때로 센다.
    #[test]
    fn an_old_image_stored_now_is_not_evicted_first() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), 1_000).unwrap();
        let blob = vec![7u8; 300];
        let day = 24 * 3_600_000;
        let now = 100 * day;
        let shared = ImageMeta {
            fetched_at: Some(now - 5 * day),
            ..meta()
        };
        c.put("local1", ImageKind::Avatar, &meta(), &blob, now - 2 * day)
            .unwrap();
        c.put("local2", ImageKind::Avatar, &meta(), &blob, now - day)
            .unwrap();
        c.put("shared", ImageKind::Avatar, &shared, &blob, now)
            .unwrap();
        c.put("new", ImageKind::Avatar, &meta(), &blob, now + 1)
            .unwrap();
        let kept = c
            .get("shared", now + 2)
            .unwrap()
            .expect("방금 넣은 이미지가 지워졌다");
        assert_eq!(kept.fetched_at, now - 5 * day);
        assert!(kept.is_fresh(now) && !kept.is_fresh(now + 3 * day));
        assert!(c.get("local1", now + 2).unwrap().is_none());
    }

    #[test]
    fn repeated_hits_within_interval_do_not_write() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), 10_000).unwrap();
        c.put("u", ImageKind::Static, &meta(), b"abc", 1_000)
            .unwrap();
        let before = c.lock().total_changes();
        for i in 0..50 {
            assert!(c.get("u", 1_000 + i * 100).unwrap().is_some());
        }
        assert_eq!(
            c.lock().total_changes(),
            before,
            "간격 안의 적중은 커밋하지 않는다"
        );
        assert!(
            c.get("u", 1_000 + ACCESS_TOUCH_INTERVAL_MS)
                .unwrap()
                .is_some()
        );
        assert_eq!(
            c.lock().total_changes(),
            before + 1,
            "간격이 지나면 한 번 갱신"
        );
    }

    #[test]
    fn running_total_follows_overwrite_missing_blob_clear_and_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), 10_000).unwrap();
        let total = |c: &ImageCache| c.total_bytes.load(Ordering::Relaxed);
        c.put("a", ImageKind::Static, &meta(), &[1; 100], 1)
            .unwrap();
        c.put("b", ImageKind::Static, &meta(), &[1; 50], 1).unwrap();
        c.put("a", ImageKind::Static, &meta(), &[1; 30], 2).unwrap(); // 덮어쓰기
        assert_eq!(total(&c), 80);
        assert_eq!(c.stats().unwrap().bytes, 80);
        drop(c);
        let c = ImageCache::open(dir.path(), 10_000).unwrap();
        assert_eq!(total(&c), 80, "다시 열면 색인에서 다시 센다");
        fs::remove_file(c.blob_path(&ImageCache::key("b"))).unwrap();
        assert!(c.get("b", 3).unwrap().is_none());
        assert_eq!(total(&c), 30);
        c.clear().unwrap();
        assert_eq!(total(&c), 0);
    }

    #[test]
    fn clear_removes_everything() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put("u1", ImageKind::Static, &meta(), b"abc", 1).unwrap();
        c.clear().unwrap();
        assert_eq!(c.stats().unwrap().entries, 0);
        assert!(c.get("u1", 2).unwrap().is_none());
        // 비운 뒤에도 다시 쓸 수 있다.
        c.put("u1", ImageKind::Static, &meta(), b"abc", 3).unwrap();
        assert!(c.get("u1", 4).unwrap().is_some());
    }

    #[test]
    fn missing_blob_is_a_miss_and_cleans_index() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put("u1", ImageKind::Static, &meta(), b"abc", 1).unwrap();
        fs::remove_file(c.blob_path(&ImageCache::key("u1"))).unwrap();
        assert!(c.get("u1", 2).unwrap().is_none());
        assert_eq!(c.stats().unwrap().entries, 0);
    }

    #[test]
    fn oversized_or_empty_bodies_are_not_stored() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put("empty", ImageKind::Static, &meta(), b"", 1).unwrap();
        c.put(
            "huge",
            ImageKind::Static,
            &meta(),
            &vec![0u8; MAX_ENTRY_BYTES + 1],
            1,
        )
        .unwrap();
        assert_eq!(c.stats().unwrap().entries, 0);
    }

    #[test]
    fn corrupt_index_is_rebuilt() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("index.sqlite"), b"not a database at all").unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put("u1", ImageKind::Static, &meta(), b"abc", 1).unwrap();
        assert!(c.get("u1", 2).unwrap().is_some());
    }

    #[test]
    fn rebuild_also_drops_stale_wal_and_damaged_tables() {
        // 표가 깨진 색인: 열기(스키마·색인 만들기)는 되지만 합계를 세다 실패한다 → 새로 만든다.
        let dir = tempfile::tempdir().unwrap();
        {
            let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
            c.put("u1", ImageKind::Static, &meta(), b"abc", 1).unwrap();
            c.lock()
                .execute_batch("DROP TABLE images; CREATE TABLE images (key TEXT PRIMARY KEY, last_access INTEGER);")
                .unwrap();
        }
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put("u2", ImageKind::Static, &meta(), b"abcd", 1).unwrap();
        assert!(c.get("u2", 2).unwrap().is_some());
        drop(c);
        // 손상 색인 + 쓰레기 -wal: 지우지 않으면 새 파일을 또 열지 못한다.
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("index.sqlite"), b"not a database at all").unwrap();
        fs::write(dir.path().join("index.sqlite-wal"), vec![0xAB; 4096]).unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put("u1", ImageKind::Static, &meta(), b"abc", 1).unwrap();
        assert!(c.get("u1", 2).unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_blob_keeps_index_and_failed_write_leaves_no_temp() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put("u1", ImageKind::Static, &meta(), b"abc", 1).unwrap();
        let blob = c.blob_path(&ImageCache::key("u1"));
        // 루트로 돌면 권한 검사가 무시되니 그때는 건너뛴다.
        fs::set_permissions(&blob, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read(&blob).is_err() {
            assert!(c.get("u1", 2).unwrap().is_none());
            assert_eq!(
                c.stats().unwrap().entries,
                1,
                "일시 읽기 오류로 색인을 지우지 않는다"
            );
            assert_eq!(c.total_bytes.load(Ordering::Relaxed), 3);
        }
        fs::set_permissions(&blob, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(c.get("u1", 3).unwrap().is_some());
        // 하위 폴더를 읽기 전용으로 — 임시 파일을 못 만들거나 못 쓰면 남는 것이 없어야 한다.
        let sub = blob.parent().unwrap().to_path_buf();
        fs::set_permissions(&sub, fs::Permissions::from_mode(0o555)).unwrap();
        let _ = c.put("u1", ImageKind::Static, &meta(), b"zzzz", 4);
        fs::set_permissions(&sub, fs::Permissions::from_mode(0o755)).unwrap();
        let leftovers: Vec<_> = fs::read_dir(&sub)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "임시 파일이 남았다: {leftovers:?}");
    }

    /// 32차 — 키 만들기를 표 방식으로 바꿔도 이미 디스크에 있는 파일 이름(옛 `format!("{b:02x}")` 결과)과 같아야 한다.
    #[test]
    fn key_matches_previous_lowercase_hex_digest() {
        for url in [
            "",
            "https://livecloud-thumb.akamaized.net/a/image_480.jpg",
            "한글 주소",
        ] {
            let old: String = Sha256::digest(url.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            assert_eq!(ImageCache::key(url), old);
        }
        assert_eq!(
            ImageCache::key("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn kind_parsing() {
        assert_eq!(ImageKind::parse("hero"), ImageKind::Live);
        assert_eq!(ImageKind::parse("avatar-lg"), ImageKind::Avatar);
        assert_eq!(ImageKind::parse("avatar-sm"), ImageKind::Avatar);
        assert_eq!(ImageKind::parse("poster"), ImageKind::Static);
    }

    /// 39차(core B01): 색인을 읽은 뒤 같은 주소의 파일이 다른 응답으로 바뀌었으면(크기가 다르다) 이전 형식·ETag 를 새
    /// 바이트에 붙여 내주지 않는다 — 없는 것으로 보고 호출자가 새로 받는다. 색인은 지우지 않는다.
    #[test]
    fn pass39_b01_blob_replaced_after_index_read_is_not_mixed_with_old_meta() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        let a = ImageMeta {
            content_type: "image/png".into(),
            etag: Some("\"A\"".into()),
            last_modified: None,
            fetched_at: None,
        };
        c.put("u1", ImageKind::Static, &a, b"aaa", 1).unwrap();
        // 다른 쓰기가 색인보다 파일을 먼저 바꾼 순간을 흉내 낸다(읽는 쪽은 잠금 밖에서 파일을 연다).
        fs::write(c.blob_path(&ImageCache::key("u1")), b"bbbbbbbbb").unwrap();
        assert!(
            c.get("u1", 2).unwrap().is_none(),
            "새 이미지에 이전 ETag·형식을 붙여 내줬다"
        );
        assert_eq!(c.stats().unwrap().entries, 1, "색인은 남긴다");
    }

    /// 39차(core A02): 비우기 세대가 바뀐 쓰기는 색인·파일을 남기지 않는다.
    #[test]
    fn pass39_a02_cancelled_put_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        c.put_unless("u1", ImageKind::Static, &meta(), b"abc", 1, || true)
            .unwrap();
        assert_eq!(c.stats().unwrap().entries, 0);
        assert_eq!(c.total_bytes.load(Ordering::Relaxed), 0);
        let key = ImageCache::key("u1");
        let shard = c.blob_path(&key).parent().unwrap().to_path_buf();
        assert_eq!(
            fs::read_dir(shard).unwrap().count(),
            0,
            "임시 파일이 남았다"
        );
        c.put_unless("u1", ImageKind::Static, &meta(), b"abc", 1, || false)
            .unwrap();
        assert!(c.get("u1", 2).unwrap().is_some());
    }

    /// 39차(PR #217 검토): 색인을 읽은 뒤 같은 주소가 **같은 길이**의 다른 응답(B)으로 바뀌면, 크기 비교로는 못 가린다 —
    /// 그래도 B 의 바이트에 A 의 ETag·형식을 붙여 내주지 않는다(없는 것으로 보고 호출자가 새로 받는다).
    #[test]
    fn pass39_same_length_replacement_after_index_read_is_not_mixed() {
        let dir = tempfile::tempdir().unwrap();
        let c = ImageCache::open(dir.path(), DEFAULT_CAP_BYTES).unwrap();
        let meta_of = |etag: &str, ct: &str| ImageMeta {
            content_type: ct.into(),
            etag: Some(etag.into()),
            last_modified: None,
            fetched_at: None,
        };
        c.put(
            "u1",
            ImageKind::Static,
            &meta_of("A", "image/png"),
            b"aaa",
            1,
        )
        .unwrap();
        *c.after_index_read.lock().unwrap() = Some(Box::new(move |c: &ImageCache| {
            c.put(
                "u1",
                ImageKind::Static,
                &meta_of("B", "image/jpeg"),
                b"bbb",
                2,
            )
            .unwrap();
        }));
        let got = c.get("u1", 3).unwrap();
        *c.after_index_read.lock().unwrap() = None;
        assert!(
            got.as_ref().is_none_or(|g| g.etag.as_deref() == Some("B")),
            "B 의 바이트에 A 의 ETag 를 붙여 내줬다: {:?}",
            got.map(|g| (g.bytes, g.etag))
        );
        // 다음 조회는 B 를 B 의 색인과 함께 내준다.
        let got = c.get("u1", 4).unwrap().unwrap();
        assert_eq!(got.bytes, b"bbb");
        assert_eq!(got.etag.as_deref(), Some("B"));
        assert_eq!(got.content_type, "image/jpeg");
    }
}

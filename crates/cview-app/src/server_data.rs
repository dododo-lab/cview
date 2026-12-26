//! Optional personal archive and shared image tier. Primary data paths remain synchronous only
//! with their local stores. An enrolled device sends archives and finished files in the background.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use cview_persistence::DataStore;
use reqwest::{Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio::sync::{Notify, Semaphore};
use url::Url;
use uuid::Uuid;

const CONFIG: &str = "server-data.json";
const IMAGE_LIMIT: usize = 2 * 1024 * 1024;
const IMAGE_TIMEOUT: Duration = Duration::from_millis(450);
const MEDIA_LIMIT: u64 = 20 * 1024 * 1024 * 1024;
const POLL: Duration = Duration::from_secs(60);
const RECORD_LIMIT: usize = 1_800_000;

#[derive(Deserialize)]
struct Config {
    endpoint: Url,
    token: String,
    device_id: Uuid,
}

pub(crate) struct SharedImage {
    pub bytes: Vec<u8>,
    pub mime: String,
    pub age_ms: i64,
}

pub(crate) struct ServerData {
    config: Config,
    client: Client,
    root: PathBuf,
    image_uploads: Arc<Semaphore>,
    wake_media: Notify,
}

#[derive(Serialize)]
struct Upload {
    kind: &'static str,
    path: PathBuf,
}

#[derive(Deserialize)]
struct StoredUpload {
    kind: String,
    path: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Change<'a> {
    kind: &'a str,
    key: &'a str,
    payload: Option<&'a Value>,
    base_revision: u64,
}

#[derive(Deserialize)]
struct Receipt {
    results: Vec<Applied>,
}

#[derive(Deserialize)]
struct Applied {
    revision: u64,
    #[serde(default)]
    conflict: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct Archived {
    kind: String,
    digest: String,
    revision: u64,
}

type ArchiveIndex = std::collections::BTreeMap<String, Archived>;

/// 지금 있는 것이 지난번에 보관하던 그것인가를 알아보는 표식(`lineage.json`) — 잃은 뒤 새로 만들었거나 옛 백업으로 바꾼 것이면 서버의
/// 옛 보관본을 덮지 않고 새 자리에 쌓는다.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Lineage {
    /// 스토어에 적어 둔 표식([`STORE_MARK`]) — 지난번 것과 이번에 적으려던 것. 둘 사이에 앱이 꺼져도 어느 쪽이든 아는 표식이다.
    store: Vec<String>,
    /// 잃었다가 새로 만든 파일 — 이름 → 몇 번째로 새로 만든 것인가.
    files: std::collections::BTreeMap<String, u32>,
}

/// 스토어에 적는 표식의 설정 이름. 실행마다 바뀐다. 보관 목록([`cview_persistence::store::archive`])에 없는 이름이라 서버로 가지 않는다.
const STORE_MARK: &str = "serverArchiveMark";

/// 스토어 파일이 지난 실행의 그것인지 보고, 아니면 새 구역을 정한다. 보관을 시작하기 전에 한 번 부른다.
///
/// 손상된 스토어를 앱이 스스로 바꿀 때는 그 자리에서 구역을 새로 정하지만, 앱을 끄고 백업 파일로 손수 바꿔 넣으면(통계 화면이 안내하는
/// 되돌리기) 앱은 모른다. 예전엔 그 다음 실행이 옛 내용으로 서버 보관본을 덮고, 백업 뒤에 생긴 기록을 서버에서 지웠다.
fn follow_store(store: &DataStore, path: &Path, mut lineage: Lineage) -> Lineage {
    // 읽지 못한 것(잠김 등)과 표식이 없는 것은 다르다 — 못 읽었으면 다음 실행에 다시 본다
    let Ok(mine) = store.load_setting::<String>(STORE_MARK) else {
        return lineage;
    };
    let mine = mine.unwrap_or_default(); // 아직 없으면 빈 글 — 그것도 아는 표식으로 적는다
    if !lineage.store.is_empty() && !lineage.store.contains(&mine) {
        if let Err(e) = store.renew_archive_scope() {
            tracing::error!("되돌린 기록의 서버 보관 자리를 정하지 못했습니다: {e}");
            return lineage;
        }
        tracing::warn!("기록 파일이 지난 실행의 것과 다릅니다 — 서버 보관을 새 자리에 쌓습니다");
    }
    let next = Uuid::new_v4().simple().to_string();
    let before = std::mem::replace(&mut lineage.store, vec![mine, next.clone()]);
    // 파일에 먼저 — 적지 못했으면 스토어도 그대로 둔다(스토어의 표식은 여전히 아는 것이다)
    if save_json(path, &lineage).is_err() {
        lineage.store = before;
    } else if let Err(e) = store.save_setting(STORE_MARK, &next) {
        tracing::warn!("서버 보관 표식을 적지 못했습니다: {e}");
    }
    lineage
}

/// 파일의 보관 열쇠 — 잃은 뒤 새로 만든 파일은 다른 열쇠에 쌓는다. 순수 함수.
fn file_key(name: &str, remade: u32) -> String {
    match remade {
        0 => format!("{FILE_SCOPE}/{name}"),
        n => format!("{FILE_SCOPE}/{name}~{n}"),
    }
}

/// 데이터 폴더의 파일(다운로드 이력·작업공간)을 보관하는 구역.
const FILE_SCOPE: &str = "file";

/// 보관 키(`<기기>/[<스토어 구역>/]<표>/<묶음>` · `<기기>/file/<이름>`)의 구역. 구역이 생기기 전의 스토어 키면 빈 글. 순수 함수.
fn scope_of(key: &str) -> &str {
    match key.split('/').nth(1) {
        Some(scope) if scope == FILE_SCOPE || scope.starts_with("store-") => scope,
        _ => "",
    }
}

fn safe_endpoint(url: &Url) -> bool {
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host().is_none()
    {
        return false;
    }
    url.scheme() == "https"
        || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]")))
}

fn valid_token(token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

impl ServerData {
    pub(crate) fn open(dir: &Path) -> Option<Arc<Self>> {
        let raw = std::fs::read(dir.join(CONFIG)).ok()?;
        let config: Config = serde_json::from_slice(&raw).ok()?;
        if !safe_endpoint(&config.endpoint) || !valid_token(&config.token) {
            tracing::warn!("CView 서버 보관 설정을 확인해 주세요");
            return None;
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .build()
            .ok()?;
        let root = dir
            .join("server-data-queue")
            .join(config.device_id.to_string());
        std::fs::create_dir_all(&root).ok()?;
        Some(Arc::new(Self {
            config,
            client,
            root,
            image_uploads: Arc::new(Semaphore::new(4)),
            wake_media: Notify::new(),
        }))
    }

    fn url(&self, suffix: &str) -> Url {
        let mut url = self.config.endpoint.clone();
        url.set_path(&format!("{}/v1/{suffix}", url.path().trim_end_matches('/')));
        url
    }

    fn request(&self, method: reqwest::Method, url: Url) -> reqwest::RequestBuilder {
        self.client
            .request(method, url)
            .bearer_auth(&self.config.token)
    }

    pub(crate) async fn image(&self, key: &str, live: bool) -> Option<SharedImage> {
        let mut url = self.url(&format!("images/{key}"));
        if live {
            url.query_pairs_mut().append_pair("live", "1");
        }
        tokio::time::timeout(IMAGE_TIMEOUT, async {
            let response = self.request(reqwest::Method::GET, url).send().await.ok()?;
            if !response.status().is_success() {
                return None;
            }
            let mime = response
                .headers()
                .get("content-type")?
                .to_str()
                .ok()?
                .to_owned();
            if !mime.starts_with("image/") {
                return None;
            }
            let age: i64 = response.headers().get("age")?.to_str().ok()?.parse().ok()?;
            let max_age = if live { 45 } else { 7 * 86400 };
            if !(0..max_age).contains(&age) {
                return None;
            }
            let bytes = bounded_body(response, IMAGE_LIMIT).await?;
            (!bytes.is_empty()).then_some(SharedImage {
                bytes,
                mime,
                age_ms: age * 1000,
            })
        })
        .await
        .ok()
        .flatten()
    }

    pub(crate) fn publish_image(
        self: &Arc<Self>,
        key: String,
        mime: String,
        bytes: Arc<Vec<u8>>,
        live: bool,
    ) {
        if bytes.len() > IMAGE_LIMIT || bytes.is_empty() {
            return;
        }
        let Ok(permit) = self.image_uploads.clone().try_acquire_owned() else {
            return;
        };
        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            let _permit = permit;
            let mut url = this.url(&format!("images/{key}"));
            if live {
                url.query_pairs_mut().append_pair("live", "1");
            }
            let _ = this
                .request(reqwest::Method::PUT, url)
                .timeout(Duration::from_secs(5))
                .header("Content-Type", mime)
                .body(bytes.as_ref().clone())
                .send()
                .await;
        });
    }

    /// The queue entry reaches disk at completion, before the app can close.
    pub(crate) fn queue_media(&self, kind: &'static str, path: &Path) {
        let job = Upload {
            kind,
            path: path.to_owned(),
        };
        let file = self.root.join(format!("media-{}.json", Uuid::new_v4()));
        if let Err(error) = save_json(&file, &job) {
            tracing::warn!("서버 보관 대기열 저장 실패: {error}");
            return;
        }
        self.wake_media.notify_one();
    }

    pub(crate) fn start(self: &Arc<Self>, store: Option<DataStore>) {
        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                this.upload_pending().await;
                tokio::select! {
                    _ = this.wake_media.notified() => {},
                    _ = tokio::time::sleep(POLL) => {},
                }
            }
        });
        if let Some(store) = store {
            let this = self.clone();
            tauri::async_runtime::spawn(async move {
                let index_path = this.root.join("records.json");
                let mut index: ArchiveIndex = std::fs::read(&index_path)
                    .ok()
                    .and_then(|data| serde_json::from_slice(&data).ok())
                    .unwrap_or_default();
                let lineage_path = this.root.join("lineage.json");
                let lineage: Lineage = std::fs::read(&lineage_path)
                    .ok()
                    .and_then(|data| serde_json::from_slice(&data).ok())
                    .unwrap_or_default();
                let mut lineage = {
                    let (store, path) = (store.clone(), lineage_path.clone());
                    let Ok(followed) =
                        tokio::task::spawn_blocking(move || follow_store(&store, &path, lineage))
                            .await
                    else {
                        return;
                    };
                    followed
                };
                let mut completed_at = None;
                loop {
                    let copy = store.clone();
                    let previous = completed_at;
                    // 전체 기록을 읽고 JSON·지문을 만드는 일은 막는 작업 스레드에서 — 예전엔 지문 계산이 재생·채팅과 같은
                    // 비동기 작업자에서 돌았다.
                    let result = tokio::task::spawn_blocking(move || {
                        let snapshot = copy.archive_snapshot_if_changed(previous).ok()??;
                        Some((snapshot.stamp, snapshot.scope, prepare(snapshot.records)?))
                    })
                    .await;
                    if let Ok(Some((stamp, scope, records))) = result
                        && this
                            .sync_records(&index_path, &mut index, records, &scope)
                            .await
                    {
                        completed_at = Some(stamp);
                    }
                    if let Some(dir) = this.root.parent().and_then(Path::parent)
                        && let Ok(files) = archive_files(dir).await
                    {
                        if this.note_lost_files(&index, &mut lineage, &files)
                            && save_json(&lineage_path, &lineage).is_err()
                        {
                            // 잃었다는 것을 적지 못했으면 이번에는 보내지 않는다 — 다음 실행이 옛 자리에 덮어쓴다
                            tokio::time::sleep(POLL).await;
                            continue;
                        }
                        if let Some(files) = prepare(place_files(files, &lineage)) {
                            this.sync_records(&index_path, &mut index, files, FILE_SCOPE)
                                .await;
                        }
                    }
                    tokio::time::sleep(POLL).await;
                }
            });
        }
    }

    /// `scope` 구역을 `records` 와 같게 맞춘다 — 바뀐 것을 보내고, 없어진 것은 지운다.
    ///
    /// 다른 구역은 건드리지 않는다. 스토어가 손상돼 새것으로 바뀌면 구역도 바뀌므로, 잃어버린 기록의 보관본은 지우지 않는다.
    /// 파일 구역([`FILE_SCOPE`])에서는 없어진 것도 지우지 않는다 — 앱은 이 파일들을 스스로 지우지 않아, 파일이 없으면 잃어버린
    /// 것이고 서버 보관본이 유일한 사본이다.
    async fn sync_records(
        &self,
        index_path: &Path,
        index: &mut ArchiveIndex,
        records: Vec<Prepared>,
        scope: &str,
    ) -> bool {
        let current: std::collections::BTreeSet<_> = records
            .iter()
            .map(|(record, _)| self.record_key(&record.key))
            .collect();
        for (record, digest) in records {
            let key = self.record_key(&record.key);
            if index.get(&key).is_some_and(|old| old.digest == digest) {
                continue;
            }
            let before = index.get(&key).map_or(0, |old| old.revision);
            let Some(revision) = self
                .send_change(&record.kind, &key, Some(&record.payload), before)
                .await
            else {
                return false;
            };
            index.insert(
                key,
                Archived {
                    kind: record.kind,
                    digest,
                    revision,
                },
            );
            if save_json(index_path, index).is_err() {
                return false;
            }
        }
        if scope == FILE_SCOPE {
            return true;
        }
        let removed: Vec<_> = index
            .keys()
            .filter(|key| scope_of(key) == scope && !current.contains(*key))
            .cloned()
            .collect();
        for key in removed {
            let old = &index[&key];
            if self
                .send_change(&old.kind, &key, None, old.revision)
                .await
                .is_none()
            {
                return false;
            }
            index.remove(&key);
            if save_json(index_path, index).is_err() {
                return false;
            }
        }
        true
    }

    fn record_key(&self, key: &str) -> String {
        format!("{}/{key}", self.config.device_id)
    }

    /// 보관하던 파일이 없어졌거나 깨졌으면 적어 둔다 — 다음에 새로 생기는 같은 이름의 파일은 다른 열쇠에 쌓는다. 바뀌었으면 참.
    ///
    /// 예전엔 다운로드 기록 파일을 잃은 뒤 하나만 받아도, 한 줄짜리 새 파일이 약 1분 안에 서버의 온전한 사본을 덮었다.
    fn note_lost_files(
        &self,
        index: &ArchiveIndex,
        lineage: &mut Lineage,
        present: &[ArchivedFile],
    ) -> bool {
        let mut changed = false;
        for (_, name) in ARCHIVED_FILES {
            let remade = lineage.files.get(name).copied().unwrap_or(0);
            let archived = index.contains_key(&self.record_key(&file_key(name, remade)));
            if archived && !present.iter().any(|file| file.name == name) {
                tracing::warn!("보관하던 {name} 이 없습니다 — 새로 생기면 서버에 따로 보관합니다");
                lineage.files.insert(name.to_owned(), remade + 1);
                changed = true;
            }
        }
        changed
    }

    async fn send_change(
        &self,
        kind: &str,
        key: &str,
        payload: Option<&Value>,
        base_revision: u64,
    ) -> Option<u64> {
        let mut base_revision = base_revision;
        // This token writes only its own device namespace. A lost acknowledgement or a
        // previous bootstrap can leave the server ahead of the local archive index.
        for _ in 0..2 {
            let response = self
                .request(reqwest::Method::POST, self.url("records"))
                .timeout(Duration::from_secs(8))
                .json(&[Change {
                    kind,
                    key,
                    payload,
                    base_revision,
                }])
                .send()
                .await
                .ok()?
                .error_for_status()
                .ok()?;
            let mut result: Receipt =
                serde_json::from_slice(&bounded_body(response, RECORD_LIMIT).await?).ok()?;
            if result.results.len() != 1 {
                return None;
            }
            let item = result.results.pop()?;
            if !item.conflict {
                return Some(item.revision);
            }
            base_revision = item.revision;
        }
        None
    }

    async fn upload_pending(&self) {
        let Ok(mut entries) = tokio::fs::read_dir(&self.root).await else {
            return;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if !entry.file_name().to_string_lossy().starts_with("media-")
                || path.extension() != Some(std::ffi::OsStr::new("json"))
            {
                continue;
            }
            let Some(job) = tokio::fs::read(&path)
                .await
                .ok()
                .and_then(|bytes| serde_json::from_slice::<StoredUpload>(&bytes).ok())
            else {
                continue;
            };
            if self.upload(&job).await {
                let _ = tokio::fs::remove_file(path).await;
            }
        }
    }

    async fn upload(&self, job: &StoredUpload) -> bool {
        let path = job.path.clone();
        let Ok(Ok((file, size, digest))) =
            tokio::task::spawn_blocking(move || open_archive_file(&path)).await
        else {
            return false;
        };
        let Some(name) = job.path.file_name().and_then(|name| name.to_str()) else {
            return false;
        };
        let name: String = name.bytes().map(|byte| format!("{byte:02x}")).collect();
        let url = self.url(&format!("media/{digest}"));
        let exists = self
            .request(reqwest::Method::HEAD, url.clone())
            .timeout(Duration::from_secs(5))
            .send()
            .await;
        match exists {
            Ok(response) if response.status().is_success() => return true,
            Ok(response) if response.status() == reqwest::StatusCode::NOT_FOUND => {}
            _ => return false,
        }
        let stream =
            futures_util::stream::try_unfold(tokio::fs::File::from_std(file), |mut file| async {
                let mut bytes = vec![0u8; 128 * 1024];
                let len = file.read(&mut bytes).await?;
                bytes.truncate(len);
                Ok::<_, std::io::Error>((len != 0).then_some((bytes, file)))
            });
        self.request(reqwest::Method::PUT, url)
            .timeout(Duration::from_secs(6 * 3600))
            .header("Content-Length", size)
            .header("X-CView-Media-Kind", job.kind.as_str())
            .header("X-CView-Media-Name", name)
            .body(reqwest::Body::wrap_stream(stream))
            .send()
            .await
            .is_ok_and(|response| response.status().is_success())
    }
}

/// 응답 본문을 `limit` 까지만 읽는다 — 넘거나 끊기면 `None`.
pub(crate) async fn bounded_body(mut response: Response, limit: usize) -> Option<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(part) = response.chunk().await.ok()? {
        if part.len() > limit - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&part);
    }
    Some(bytes)
}

fn open_archive_file(path: &Path) -> std::io::Result<(std::fs::File, u64, String)> {
    let mut file = std::fs::File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || !(1..=MEDIA_LIMIT).contains(&meta.len()) {
        return Err(std::io::Error::other("파일 크기 또는 형식을 확인해 주세요"));
    }
    let mut hash = Sha256::new();
    let mut bytes = vec![0; 128 * 1024];
    loop {
        let len = file.read(&mut bytes)?;
        if len == 0 {
            break;
        }
        hash.update(&bytes[..len]);
    }
    file.seek(SeekFrom::Start(0))?;
    Ok((file, meta.len(), format!("{:x}", hash.finalize())))
}

/// 보낼 기록과 그 내용의 지문.
type Prepared = (cview_persistence::store::archive::ArchiveRecord, String);

/// 기록마다 지문을 붙인다 — 하나라도 JSON 으로 만들지 못하면 `None`.
fn prepare(
    records: Vec<cview_persistence::store::archive::ArchiveRecord>,
) -> Option<Vec<Prepared>> {
    records
        .into_iter()
        .map(|record| {
            let bytes = serde_json::to_vec(&record.payload).ok()?;
            Some((record, format!("{:x}", Sha256::digest(&bytes))))
        })
        .collect()
}

fn save_json(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    cview_persistence::json::write_atomic(path, &serde_json::to_vec(value)?)
}

/// 데이터 폴더에서 보관하는 파일 — (갈래, 이름).
const ARCHIVED_FILES: [(&str, &str); 4] = [
    (
        "downloads",
        cview_persistence::download_history::DownloadHistoryDocument::FILE_NAME,
    ),
    ("workspace", "multichat-workspace.v1.json"),
    ("workspace", "multichat-presets.json"),
    ("workspace", "multiLiveLayoutPrefs.json"),
];

struct ArchivedFile {
    kind: &'static str,
    name: &'static str,
    content: Value,
}

/// 지금 있는 보관 대상 파일. 내용이 깨진 파일은 없는 것으로 친다 — 앱도 그 파일을 옆으로 옮기고 새로 시작한다.
/// 지금 읽지 못한 것(잠김·권한)은 오류로 돌려줘 이번 차례를 건너뛴다.
async fn archive_files(dir: &Path) -> std::io::Result<Vec<ArchivedFile>> {
    let mut files = Vec::new();
    for (kind, name) in ARCHIVED_FILES {
        let bytes = match tokio::fs::read(dir.join(name)).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        if bytes.len() > RECORD_LIMIT {
            return Err(std::io::Error::other("서버 보관용 설정 파일 크기 상한"));
        }
        if let Ok(content) = serde_json::from_slice(&bytes) {
            files.push(ArchivedFile {
                kind,
                name,
                content,
            });
        }
    }
    Ok(files)
}

/// 파일마다 보관 열쇠를 정한다. 순수 함수.
fn place_files(
    files: Vec<ArchivedFile>,
    lineage: &Lineage,
) -> Vec<cview_persistence::store::archive::ArchiveRecord> {
    files
        .into_iter()
        .map(|file| cview_persistence::store::archive::ArchiveRecord {
            kind: file.kind.to_owned(),
            key: file_key(
                file.name,
                lineage.files.get(file.name).copied().unwrap_or(0),
            ),
            payload: serde_json::json!({ "file": file.name, "value": file.content }),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use cview_persistence::store::archive::ArchiveRecord;
    use std::sync::Mutex;
    use tokio::io::AsyncWriteExt;

    /// 받은 변경을 (키, 삭제인가)로 적고 늘 받아 주는 보관 서버.
    async fn archive_server() -> (Url, Arc<Mutex<Vec<(String, bool)>>>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut raw = Vec::new();
                let body = loop {
                    let mut part = [0u8; 4096];
                    let len = socket.read(&mut part).await.unwrap_or(0);
                    raw.extend_from_slice(&part[..len]);
                    let text = String::from_utf8_lossy(&raw).to_string();
                    if let Some((_, body)) = text.split_once("\r\n\r\n")
                        && let Ok(body) = serde_json::from_str::<Vec<Value>>(body)
                    {
                        break body;
                    }
                    assert_ne!(len, 0, "요청이 끊겼다");
                };
                log.lock().unwrap().push((
                    body[0]["key"].as_str().unwrap().to_owned(),
                    body[0]["payload"].is_null(),
                ));
                let reply = r#"{"results":[{"revision":7}]}"#;
                let _ = socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                            reply.len()
                        )
                        .as_bytes(),
                    )
                    .await;
            }
        });
        let url = Url::parse(&format!("http://127.0.0.1:{port}")).unwrap();
        (url, seen)
    }

    fn record(key: &str, value: i64) -> ArchiveRecord {
        ArchiveRecord {
            kind: "watch-history".into(),
            key: key.into(),
            payload: serde_json::json!({ "rows": [value] }),
        }
    }

    /// 스토어가 새것으로 바뀌면(구역이 바뀜) 옛 보관본을 지우지도 덮지도 않는다. 같은 스토어에서 지운 것은 예전처럼 지운다.
    #[tokio::test]
    async fn a_replaced_store_leaves_the_previous_archive_alone() {
        let (endpoint, seen) = archive_server().await;
        let directory = tempfile::tempdir().unwrap();
        let device = Uuid::new_v4();
        std::fs::write(
            directory.path().join(CONFIG),
            serde_json::json!({ "endpoint": endpoint, "token": "ab".repeat(32), "device_id": device })
                .to_string(),
        )
        .unwrap();
        let server = ServerData::open(directory.path()).unwrap();
        let path = server.root.join("records.json");
        let mut index = ArchiveIndex::new();
        let ready = |records| prepare(records).unwrap();
        let old = ready(vec![
            record("WatchHistory/0", 1),
            record("WatchHistory/1", 2),
        ]);
        assert!(server.sync_records(&path, &mut index, old, "").await);
        let files = ready(vec![record("file/a.json", 3), record("file/b.json", 4)]);
        assert!(
            server
                .sync_records(&path, &mut index, files, FILE_SCOPE)
                .await
        );
        seen.lock().unwrap().clear();

        // 파일 하나가 사라졌다 — 보관본은 그대로 둔다
        let left = ready(vec![record("file/a.json", 3)]);
        assert!(
            server
                .sync_records(&path, &mut index, left, FILE_SCOPE)
                .await
        );
        assert!(
            seen.lock().unwrap().is_empty(),
            "사라진 파일의 유일한 보관본을 지웠다"
        );

        let scope = "store-0000beef";
        let fresh = || record("store-0000beef/WatchHistory/0", 9);
        let extra = record("store-0000beef/WatchHistory/1", 10);
        assert!(
            server
                .sync_records(&path, &mut index, ready(vec![fresh(), extra]), scope)
                .await
        );
        let key = |rest: &str| format!("{device}/{rest}");
        assert_eq!(
            std::mem::take(&mut *seen.lock().unwrap()),
            [
                (key("store-0000beef/WatchHistory/0"), false),
                (key("store-0000beef/WatchHistory/1"), false),
            ],
            "옛 스토어나 파일의 보관본을 건드렸다"
        );

        assert!(
            server
                .sync_records(&path, &mut index, ready(vec![fresh()]), scope)
                .await
        );
        assert_eq!(
            *seen.lock().unwrap(),
            [(key("store-0000beef/WatchHistory/1"), true)],
            "지금 스토어에서 지운 기록은 서버에서도 지운다"
        );
    }

    /// 백업 파일로 손수 되돌린 스토어는 새 구역에 쌓는다. 보통 실행과, 표식을 적다가 꺼진 실행에서는 구역이 그대로다.
    #[test]
    fn a_store_restored_by_hand_gets_a_new_archive_scope() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("store.sqlite");
        let marks = directory.path().join("lineage.json");
        let backup = directory.path().join("backup.sqlite");
        let run = |change: &dyn Fn(&DataStore)| {
            let store = DataStore::open(&path).unwrap();
            let known: Lineage = std::fs::read(&marks)
                .ok()
                .and_then(|data| serde_json::from_slice(&data).ok())
                .unwrap_or_default();
            follow_store(&store, &marks, known);
            change(&store);
            store
                .archive_snapshot_if_changed(None)
                .unwrap()
                .unwrap()
                .scope
        };
        let first = run(&|_| {});
        std::fs::copy(&path, &backup).unwrap(); // 닫힌 스토어 — WAL 까지 합쳐졌다
        assert_eq!(run(&|_| {}), first, "보통 실행에서 구역이 바뀌었다");

        // 표식을 파일에만 적고 꺼졌다
        let mut half: Lineage = serde_json::from_slice(&std::fs::read(&marks).unwrap()).unwrap();
        half.store = vec![half.store.pop().unwrap(), "적지 못한 표식".into()];
        save_json(&marks, &half).unwrap();
        assert_eq!(run(&|_| {}), first, "꺼진 실행 뒤 구역이 바뀌었다");

        for tail in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(directory.path().join(format!("store.sqlite{tail}")));
        }
        std::fs::copy(&backup, &path).unwrap();
        let restored = run(&|_| {});
        assert_ne!(restored, first, "되돌린 스토어가 옛 보관본을 덮는다");
        assert_eq!(run(&|_| {}), restored, "되돌린 뒤의 보통 실행");
        // 표식은 서버로 가지 않는다
        let store = DataStore::open(&path).unwrap();
        let sent = store.archive_snapshot_if_changed(None).unwrap().unwrap();
        assert!(
            !format!(
                "{:?}",
                sent.records.iter().map(|r| &r.payload).collect::<Vec<_>>()
            )
            .contains(STORE_MARK)
        );
    }

    /// 보관하던 파일을 잃은 뒤 새로 생긴 같은 이름의 파일은 다른 열쇠에 쌓는다.
    #[tokio::test]
    async fn a_file_made_again_after_a_loss_keeps_the_old_archive() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join(CONFIG),
            serde_json::json!({ "endpoint": "https://data.example", "token": "ab".repeat(32), "device_id": Uuid::new_v4() })
                .to_string(),
        )
        .unwrap();
        let server = ServerData::open(directory.path()).unwrap();
        let name = "multichat-presets.json";
        let write = |text: &str| std::fs::write(directory.path().join(name), text).unwrap();
        let mut lineage = Lineage::default();
        let mut index = ArchiveIndex::new();
        let keys = |files, lineage: &Lineage| {
            place_files(files, lineage)
                .into_iter()
                .map(|record| record.key)
                .collect::<Vec<_>>()
        };

        // 보관한 적 없는 파일이 없는 것은 잃은 것이 아니다
        let none = archive_files(directory.path()).await.unwrap();
        assert!(!server.note_lost_files(&index, &mut lineage, &none));
        write(r#"{"presets":[1,2,3]}"#);
        let files = archive_files(directory.path()).await.unwrap();
        assert!(!server.note_lost_files(&index, &mut lineage, &files));
        let first = keys(files, &lineage);
        assert_eq!(first, ["file/multichat-presets.json"]);
        index.insert(
            server.record_key(&first[0]),
            Archived {
                kind: "workspace".into(),
                digest: "d".into(),
                revision: 1,
            },
        );

        // 깨졌다(없어진 것과 같다) → 한 번만 적고, 새로 생긴 파일은 새 자리로
        write("{\"presets\":[1,");
        let broken = archive_files(directory.path()).await.unwrap();
        assert!(server.note_lost_files(&index, &mut lineage, &broken));
        assert!(!server.note_lost_files(&index, &mut lineage, &broken));
        write(r#"{"presets":[]}"#);
        let again = archive_files(directory.path()).await.unwrap();
        assert!(!server.note_lost_files(&index, &mut lineage, &again));
        let second = keys(again, &lineage);
        assert_eq!(second, ["file/multichat-presets.json~1"]);
        assert_eq!(scope_of(&server.record_key(&second[0])), FILE_SCOPE);
    }

    #[test]
    fn archive_keys_name_their_scope() {
        assert_eq!(scope_of("dev/WatchHistory/3"), "");
        assert_eq!(scope_of("dev/file/multichat-presets.json"), "file");
        assert_eq!(
            scope_of("dev/store-0000beef/WatchHistory/3"),
            "store-0000beef"
        );
    }

    #[test]
    fn requires_https_or_an_explicit_loopback_tunnel() {
        for endpoint in [
            "https://data.example",
            "http://127.0.0.1:18737",
            "http://[::1]:18737",
        ] {
            assert!(safe_endpoint(&Url::parse(endpoint).unwrap()), "{endpoint}");
        }
        for endpoint in [
            "http://example.com",
            "https://x@example.com",
            "https://example.com?key=foo",
            "file:///tmp/config",
        ] {
            assert!(!safe_endpoint(&Url::parse(endpoint).unwrap()), "{endpoint}");
        }
        assert!(valid_token(&"ab".repeat(32)));
        assert!(!valid_token(&"gg".repeat(32)));
    }

    #[test]
    fn archive_file_digest_preserves_the_original_read_position() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("recording.ts");
        std::fs::write(&path, b"contents").unwrap();
        let (mut file, size, digest) = open_archive_file(&path).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        assert_eq!(size, 8);
        assert_eq!(digest, format!("{:x}", Sha256::digest(&bytes)));
        assert_eq!(bytes, b"contents");
    }
}

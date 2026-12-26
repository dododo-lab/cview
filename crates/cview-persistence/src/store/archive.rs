//! Selected portable SQLite data for a device-scoped server archive.
//!
//! 보관 키는 `<스토어 구역>/<표>/<묶음 번호>` 다. 구역은 스토어 파일마다 다르다([`DataStore::renew_archive_scope`]) — 묶음
//! 번호는 행 id 에서 나와, 손상된 스토어를 새것이나 옛 백업으로 바꾸면 같은 키가 전혀 다른 내용을 가리킨다. 예전엔 구역이
//! 없어 그때 서버의 보관본(잃어버린 기록의 유일한 사본)을 새 스토어 내용으로 덮고, 새 스토어에 없는 묶음은 지웠다.

use rusqlite::{Connection, OpenFlags, types::ValueRef};
use serde_json::{Map, Value};

use crate::error::Result;

use super::DataStore;

const TABLES: &[(&str, &str, &str)] = &[
    ("favorites", "PersistedChannel", ""),
    ("watch-history", "WatchHistory", ""),
    ("watch-history", "PersistedStatistic", ""),
    (
        "settings",
        "PersistedSetting",
        "WHERE key IN ('player','chat','general','appearance','network','keyboard','channelNotifications','multiLive','multiChat','multiChatStandalone')",
    ),
    ("library", "StreamBookmark", ""),
    ("library", "PersistedClipPlayback", ""),
    ("library", "PersistedVODPlayback", ""),
    ("library", "PersistedVODWatchLater", ""),
    (
        "public-catalog",
        "CachedLiveChannel",
        "WHERE instr(sources,'following')=0",
    ),
    ("public-catalog", "CachedCategoryStat", ""),
    ("public-catalog", "CachedClip", ""),
    ("public-catalog", "CachedVOD", ""),
    ("public-catalog", "CategorySnapshot", ""),
];

pub struct ArchiveRecord {
    pub kind: String,
    pub key: String,
    pub payload: Value,
}

pub struct ArchiveSnapshot {
    pub stamp: i64,
    /// 이 스토어의 보관 구역 — 구역이 생기기 전에 만든 스토어는 빈 글(키에도 붙지 않는다).
    pub scope: String,
    pub records: Vec<ArchiveRecord>,
}

/// 보관 구역 이름 — `application_id` 가 0(구역이 생기기 전의 스토어)이면 빈 글.
fn archive_scope(conn: &Connection) -> Result<String> {
    let id: i32 = conn.pragma_query_value(None, "application_id", |row| row.get(0))?;
    Ok(match id {
        0 => String::new(),
        id => format!("store-{:08x}", id.cast_unsigned()),
    })
}

impl DataStore {
    /// 이 스토어의 보관 구역을 새로 정한다 — 스토어를 새로 만들었거나 백업에서 되돌린 직후, 보관을 시작하기 전에 부른다.
    /// 이전 구역의 서버 보관본은 덮지도 지우지도 않고 그대로 남는다.
    ///
    /// 구역 번호는 파일 머리의 `application_id` 에 둔다(표 구조가 바뀌지 않는다).
    pub fn renew_archive_scope(&self) -> Result<()> {
        let mut id = 0;
        while id == 0 {
            let bytes = uuid::Uuid::new_v4().into_bytes();
            id = i32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        }
        self.read(|conn| Ok(conn.pragma_update(None, "application_id", id)?))
    }

    /// Use the writer only to check for changes. Read file stores through a separate
    /// SQLite snapshot so archiving a large history does not block local writes.
    pub fn archive_snapshot_if_changed(
        &self,
        prior: Option<i64>,
    ) -> Result<Option<ArchiveSnapshot>> {
        let stamp =
            self.read(|conn| Ok(conn.query_row("SELECT total_changes()", [], |row| row.get(0))?))?;
        if prior == Some(stamp) {
            return Ok(None);
        }
        let (scope, records) = if let Some(path) = self.path() {
            let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            conn.busy_timeout(std::time::Duration::from_secs(3))?;
            let transaction = conn.unchecked_transaction()?;
            snapshot(&transaction)?
        } else {
            self.read(snapshot)?
        };
        Ok(Some(ArchiveSnapshot {
            stamp,
            scope,
            records,
        }))
    }
}

fn snapshot(conn: &Connection) -> Result<(String, Vec<ArchiveRecord>)> {
    let scope = archive_scope(conn)?;
    let mut records = Vec::new();
    for (kind, table, filter) in TABLES {
        let mut statement = conn.prepare(&format!("SELECT * FROM {table} {filter} ORDER BY id"))?;
        let columns: Vec<String> = statement.column_names().map(str::to_string).collect();
        let mut rows = statement.query([])?;
        let mut block = None;
        let mut block_rows = Vec::new();
        while let Some(row) = rows.next()? {
            let id: i64 = row.get("id")?;
            let mut data = Map::new();
            for (index, column) in columns.iter().enumerate() {
                if column == "clipURL" {
                    continue;
                }
                let value = match row.get_ref(index)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(value) => Value::from(value),
                    ValueRef::Real(value) => Value::from(value),
                    ValueRef::Text(value) => Value::from(String::from_utf8_lossy(value).as_ref()),
                    ValueRef::Blob(value) => serde_json::from_slice(value).unwrap_or(Value::Null),
                };
                data.insert(column.clone(), value);
            }
            let row_block = id.div_euclid(64);
            if let Some(previous) = block.filter(|previous| *previous != row_block) {
                push_record(
                    &mut records,
                    kind,
                    table,
                    previous,
                    std::mem::take(&mut block_rows),
                );
            }
            block = Some(row_block);
            block_rows.push(Value::Object(data));
        }
        if let Some(last) = block {
            push_record(&mut records, kind, table, last, block_rows);
        }
    }
    if !scope.is_empty() {
        for record in &mut records {
            record.key = format!("{scope}/{}", record.key);
        }
    }
    Ok((scope, records))
}

fn push_record(
    records: &mut Vec<ArchiveRecord>,
    kind: &str,
    table: &str,
    block: i64,
    rows: Vec<Value>,
) {
    records.push(ArchiveRecord {
        kind: kind.to_string(),
        key: format!("{table}/{block}"),
        payload: serde_json::json!({ "table": table, "rows": rows }),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// 구역이 생기기 전의 스토어는 예전 키를 그대로 쓰고, 새로 정하면 모든 키가 새 구역으로 옮겨 간다(다시 열어도 같다).
    #[test]
    fn renewed_scope_moves_every_key_and_survives_reopening() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("scope.sqlite");
        let store = DataStore::open(&path).unwrap();
        store.save_setting("player", &1).unwrap();
        let take = |store: &DataStore| store.archive_snapshot_if_changed(None).unwrap().unwrap();
        let old = take(&store);
        assert_eq!(old.scope, "");
        assert_eq!(old.records[0].key, "PersistedSetting/0");

        store.renew_archive_scope().unwrap();
        let renewed = take(&store);
        assert!(renewed.scope.starts_with("store-"), "{}", renewed.scope);
        assert_eq!(
            renewed.records[0].key,
            format!("{}/PersistedSetting/0", renewed.scope)
        );
        drop(store);
        let store = DataStore::open(&path).unwrap();
        assert_eq!(take(&store).scope, renewed.scope);
        store.renew_archive_scope().unwrap();
        assert_ne!(take(&store).scope, renewed.scope);
    }

    #[test]
    fn archive_uses_the_portable_setting_allowlist_and_changes_after_commit() {
        let directory = tempfile::tempdir().unwrap();
        let store = DataStore::open(directory.path().join("archive.sqlite")).unwrap();
        let empty = store.archive_snapshot_if_changed(None).unwrap().unwrap();
        assert!(empty.records.is_empty());
        assert!(
            store
                .archive_snapshot_if_changed(Some(empty.stamp))
                .unwrap()
                .is_none()
        );

        store
            .save_settings(&HashMap::from([
                ("player".to_owned(), br#"{"volume":42}"#.to_vec()),
                ("sync".to_owned(), br#"{"endpoint":"fixture"}"#.to_vec()),
                ("oauth".to_owned(), br#"{"token":"fixture"}"#.to_vec()),
            ]))
            .unwrap();

        let updated = store
            .archive_snapshot_if_changed(Some(empty.stamp))
            .unwrap()
            .unwrap();
        assert_eq!(updated.records.len(), 1);
        assert_eq!(updated.records[0].kind, "settings");
        let rows = updated.records[0].payload["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["key"], "player");
        assert_eq!(rows[0]["valueData"]["volume"], 42);
    }
}

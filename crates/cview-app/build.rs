use std::path::Path;

/// 내부판이 믿는 업데이트 피드 서명 공개 키.
const INTERNAL_KEYS: &str = "update-signing-keys.txt";
/// 외부 배포판이 믿는 공개 키 — 키가 아직 없으면(주석뿐) 내부판 키로 대신한다.
const PUBLIC_KEYS: &str = "update-signing-keys-public.txt";

fn main() {
    println!("cargo:rerun-if-env-changed=CVIEW_UPDATE_URL");
    println!("cargo:rerun-if-env-changed=CVIEW_PUBLIC_EDITION");
    embed_trusted_keys();
    tauri_build::build()
}

/// 외부 배포판인가 — `src/lib.rs` 의 `is_public_edition` 과 같은 규칙.
fn public_edition() -> bool {
    std::env::var_os("CARGO_FEATURE_COMMERCE").is_none()
        || std::env::var("CVIEW_PUBLIC_EDITION")
            .is_ok_and(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
}

/// 이 판이 믿을 키 파일을 골라 `updater.rs` 의 `TRUSTED_KEYS` 로 넘긴다.
fn embed_trusted_keys() {
    let root = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let root = Path::new(&root);
    println!("cargo:rerun-if-changed={INTERNAL_KEYS}");
    println!("cargo:rerun-if-changed={PUBLIC_KEYS}");
    let file = if !public_edition() {
        INTERNAL_KEYS
    } else if has_keys(&root.join(PUBLIC_KEYS)) {
        PUBLIC_KEYS
    } else {
        println!(
            "cargo:warning={PUBLIC_KEYS} 에 키가 없어 외부 배포판이 내부판 서명 키를 믿습니다 — \
             scripts/publish-public-site.py --init-signing-key 로 전용 키를 만드세요"
        );
        INTERNAL_KEYS
    };
    println!(
        "cargo:rustc-env=CVIEW_TRUSTED_KEYS_FILE={}",
        root.join(file).display()
    );
}

/// 키 줄이 있는가. 32바이트 base64 가 아닌 줄이 있으면 빌드를 멈춘다 — 잘못 적은 키를 '키 없음'으로 보고 넘어가지 않게.
fn has_keys(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    let keys: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    for key in &keys {
        let body = key.strip_suffix('=').unwrap_or("");
        let base64 = |b: u8| b.is_ascii_alphanumeric() || b == b'+' || b == b'/';
        assert!(
            body.len() == 43 && body.bytes().all(base64),
            "{}: 원시 32바이트 ed25519 공개 키(base64)가 아닌 줄이 있습니다",
            path.display()
        );
    }
    !keys.is_empty()
}

//! 검증 — 설치 파일 SHA-256·자동 설치 조건, 업데이트 피드 서명(ed25519), 경로에 쓰는 버전 모양.

use base64::Engine;
use cview_app_core::services::update_service::{GitHubAsset, GitHubRelease};
use sha2::{Digest, Sha256};

use super::TRUSTED_KEYS;

/// 64자리 16진수 SHA-256 → 바이트. 대소문자는 가리지 않는다. 순수 함수.
pub fn parse_sha256(value: &str) -> Option<[u8; 32]> {
    let v = value.trim();
    if v.len() != 64 || !v.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&v[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

/// OS 별 자동 설치가 다루는 설치 파일 확장자.
pub(super) fn installer_ext(os: &str) -> Option<&'static str> {
    match os {
        "macos" => Some(".dmg"),
        "windows" => Some(".exe"),
        _ => None,
    }
}

/// 이 자산을 앱 안에서 받아 설치할 수 있는가 — 지원 OS · 맞는 형식 · 크기 · SHA-256. 순수 함수.
pub fn can_auto_install(asset: &GitHubAsset, os: &str) -> bool {
    let Some(ext) = installer_ext(os) else {
        return false;
    };
    asset.size > 0
        && asset.name.to_lowercase().ends_with(ext)
        && asset.sha256.as_deref().and_then(parse_sha256).is_some()
}

/// 서명 대상 첫 줄 — `release_gateway.SIGNATURE_FORMAT` 과 같아야 한다.
const SIGNATURE_FORMAT: &str = "cview-update-signature-v1";

/// 서명 대상 바이트 — `release_gateway.signed_payload` 와 같은 형식. 공백이 든 필드는 거부한다. 순수 함수.
pub fn signed_payload(release: &GitHubRelease) -> Option<Vec<u8>> {
    let mut rows: Vec<Vec<String>> = vec![
        vec![SIGNATURE_FORMAT.into()],
        vec!["version".into(), release.version_string().into()],
        vec!["release".into(), release.html_url.as_ref()?.to_string()],
        vec![
            "notes".into(),
            hex(&Sha256::digest(
                release.body.as_deref().unwrap_or("").as_bytes(),
            )),
        ],
    ];
    let mut assets: Vec<&GitHubAsset> = release.assets.iter().collect();
    assets.sort_by(|a, b| a.name.cmp(&b.name));
    for a in assets {
        if a.size <= 0 {
            return None;
        }
        rows.push(vec![
            "asset".into(),
            a.name.clone(),
            a.size.to_string(),
            a.sha256.clone()?,
            a.browser_download_url.to_string(),
        ]);
    }
    // 필드 안의 공백·제어 문자는 줄·필드 경계를 흐리므로 받지 않는다(서버 쪽도 같은 규칙).
    let clean = rows
        .iter()
        .flatten()
        .all(|f| !f.is_empty() && !f.chars().any(|c| c.is_whitespace() || c.is_control()));
    let text: String = rows.iter().map(|r| r.join(" ") + "\n").collect();
    clean.then(|| text.into_bytes())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 공개 키 ID — SHA-256 앞 8바이트 16진수.
fn key_id(key: &[u8]) -> String {
    hex(&Sha256::digest(key)[..8])
}

/// `keys`(한 줄에 base64 공개 키 하나, `#` 주석) 중 하나로 피드 서명이 맞는가. 순수 함수.
pub fn verify_release_signature(release: &GitHubRelease, keys: &str) -> Result<(), &'static str> {
    let b64 = base64::engine::general_purpose::STANDARD;
    let sig = release.signature.as_ref().ok_or("서명 없는 피드")?;
    if sig.alg != "ed25519" {
        return Err("지원하지 않는 서명 방식");
    }
    let key = keys
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .filter_map(|l| b64.decode(l).ok())
        .filter(|k| k.len() == 32)
        .find(|k| key_id(k) == sig.key_id)
        .ok_or("신뢰하지 않는 서명 키")?;
    let value = b64.decode(&sig.value).map_err(|_| "서명 형식 오류")?;
    let payload = signed_payload(release).ok_or("서명 대상 형식 오류")?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
        .verify(&payload, &value)
        .map_err(|_| "서명 불일치")
}

/// 이 앱에 넣은 키로 피드 서명을 확인한다.
pub fn release_is_signed(release: &GitHubRelease) -> bool {
    match verify_release_signature(release, TRUSTED_KEYS) {
        Ok(()) => true,
        Err(why) => {
            tracing::warn!("업데이트 피드 서명 확인 실패: {why}");
            false
        }
    }
}

/// 경로에 쓰는 버전은 `1.2.3` 꼴만. 순수 함수.
pub(super) fn plain_version(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 6 && p.bytes().all(|b| b.is_ascii_digit()))
}

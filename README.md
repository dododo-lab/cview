# CView (Public Edition)

치지직(CHZZK)을 위한 데스크톱 라이브·멀티라이브·채팅 뷰어 (Rust + Tauri 2 · macOS Apple Silicon / Windows x64·ARM64).

- 홈페이지 및 다운로드: https://cv.dododo.app/
- 릴리스: https://github.com/dododo-lab/cview/releases

## 공개 배포판 안내

- 라이브·멀티라이브·다시보기·클립 재생과 채팅·멀티채팅 기능에 집중한 순수 시청·채팅 버전입니다.
- **후원·구독 결제/실행 기능은 포함하지 않습니다.** 채팅창의 구독·도네이션 알림 카드 표시, 고액 후원 이펙트, 후원 목록·TTS 읽어주기, 구독자 배지 표시는 그대로 동작합니다.
- 치트키 미가입 계정은 macOS·Windows 모두 치지직 웹과 동일한 프리롤 광고가 표시됩니다.

## 빌드 방법

Rust `rust-toolchain.toml` 버전과 Tauri CLI가 필요합니다.

```sh
cd crates/cview-app
cargo tauri build
```

## 라이선스

GPL-3.0-only ([LICENSE](LICENSE))

---

CView는 NAVER·치지직과 관련 없는 독립적인 비공식 오픈소스 프로젝트입니다.

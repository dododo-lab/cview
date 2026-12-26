# CView 홈페이지

`cv.dododo.app`의 홈, 앱 소개, 다운로드 센터 원본이다. HTML·CSS·ES 모듈로 구성하며 npm 설치나 번들링은 필요하지 않다. 앱의 디자인 토큰에 맞춘 어두운 배경, 민트 포인트와 Pretendard를 사용한다. 스크린샷은 `docs/screenshots/`의 모의 데이터 화면이며 페이지에서도 이를 표시한다. 글꼴의 라이선스는 `assets/Pretendard-OFL.txt`에 있다.

## 미리보기와 검사

저장소 루트에서:

```sh
python3 -B tools/website/preview.py --port 4173
node --test tools/website/release-data.test.mjs
python3 -B -m unittest discover -s tools/website -p 'test_*.py' -v
```

미리보기 주소는 `http://127.0.0.1:4173/`이다. 최신 피드와 릴리스 목록만 기존 HTTPS 서버에서 읽으며, 설치 파일은 기존 릴리스 주소로 연결한다. 운영 서버와 같은 CSP로 검사한다.

## 기존 Windows 서버에 적용

기존 사이트를 다른 호스팅으로 옮기지 않는다. 인증된 파일 공유로 서버의 사이트 폴더에 접근한 뒤 아래 명령의 경로를 실제 마운트 경로로 바꾼다. 서버 주소·계정·인증 정보는 저장소에 기록하지 않는다.

```sh
python3 tools/website/deploy.py --root /마운트/경로/CViewUpdates/site --backup-root /마운트/경로/CViewUpdates/website-backups
python3 tools/website/deploy.py --root /마운트/경로/CViewUpdates/site --backup-root /마운트/경로/CViewUpdates/website-backups --apply
```

기본 명령은 변경 목록만 보여준다. `--apply`는 교체할 기존 파일을 공개 경로 밖에 백업하고, 파일별로 원자적으로 바꾼 뒤 SHA-256을 확인한다. 실패하면 이미 바꾼 파일을 복구한다. `releases/`의 설치 파일·manifest·피드, `health.json`, `web.config`는 교체하지 않는다. 기존 CSS·JS와 예전 릴리스 페이지도 유지한다.

적용 시 실제 `releases/<버전>/manifest.json`을 읽어 `release-catalog.json`을 갱신한다. 최신 버전은 항상 `/releases/latest.json`에서 별도로 읽는다. 파일명·버전·크기·체크섬을 검사하고 다운로드 주소는 기존 같은 출처의 릴리스 경로로 만든다. 피드에 임의의 외부 주소가 있어도 다운로드 버튼에 사용하지 않는다.

적용 후 공개 HTTPS 주소에서 세 페이지, JS·CSS·글꼴의 MIME, 최신 설치 파일 세 개의 HEAD 응답과 크기를 확인한다. 브라우저에서 미리보기 전환, 모바일 메뉴, 이전 버전 검색·더 보기, 체크섬 펼치기·복사도 확인한다. 이 작업은 앱 릴리스 빌드·버전 증가·설치·재생 검증을 수행하지 않는다.

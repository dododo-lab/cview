//! 자식 프로세스를 시간 제한 안에서 실행한다 — 업데이트 설치 도구(hdiutil·ditto·codesign·spctl·plutil)가 멈춰도
//! (네트워크를 기다리는 공증 확인, 응답 없는 디스크 이미지 등) 설치 작업이 끝나고 `INSTALLING` 이 풀린다. 예전엔
//! `Command::output()` 이 끝없이 기다려 "설치하는 중"에 멈추고 앱을 다시 켤 때까지 다시 시도할 수 없었다.
//!
//! macOS(`mac`·`brew`)와 Windows(`winget`)가 쓴다. OS 와 상관없는 코드라 Linux 검사 서버의 테스트에서도 컴파일·검사한다.

use std::io::Read;
use std::process::{Command, Output, Stdio};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// 끝났는지 다시 보는 간격.
const POLL: Duration = Duration::from_millis(50);

#[derive(Debug)]
pub(super) enum RunError {
    /// 실행하지 못했다.
    Spawn(std::io::Error),
    /// 시간 안에 끝나지 않아 죽였다.
    TimedOut(Duration),
    /// 끝났는지 확인하지 못했다(죽였다).
    Wait(std::io::Error),
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Spawn(e) | Self::Wait(e) => write!(f, "{e}"),
            Self::TimedOut(limit) => write!(
                f,
                "{}초 안에 끝나지 않아 중단했습니다",
                limit.as_secs().max(1)
            ),
        }
    }
}

/// `cmd` 를 표준 입력 없이 실행해 출력을 모은다. `limit` 이 지나면 죽이고 [`RunError::TimedOut`].
pub(super) fn output_with_timeout(cmd: &mut Command, limit: Duration) -> Result<Output, RunError> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(RunError::Spawn)?;
    // 출력은 따로 읽는다 — 파이프가 가득 차면 자식이 쓰기에서 멈춰 끝나지 않는다.
    let stdout = child.stdout.take().map(read_in_background);
    let stderr = child.stderr.take().map(read_in_background);
    let deadline = Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                kill_and_reap(&mut child);
                // 읽는 스레드는 기다리지 않는다 — 손자 프로세스가 파이프를 쥐고 있으면 끝나지 않을 수 있다.
                return Err(RunError::TimedOut(limit));
            }
            Ok(None) => std::thread::sleep(POLL),
            Err(e) => {
                kill_and_reap(&mut child);
                return Err(RunError::Wait(e));
            }
        }
    };
    let collect =
        |h: Option<JoinHandle<Vec<u8>>>| h.and_then(|h| h.join().ok()).unwrap_or_default();
    Ok(Output {
        status,
        stdout: collect(stdout),
        stderr: collect(stderr),
    })
}

/// 죽이고 거둔다. 죽이지 못했으면(권한 등) 거두려고 기다리지 않는다 — 기다리면 시간 제한이 소용없다.
fn kill_and_reap(child: &mut std::process::Child) {
    if child.kill().is_ok() {
        let _ = child.wait();
    }
}

fn read_in_background<R: Read + Send + 'static>(mut reader: R) -> JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        buf
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn finished_command_returns_its_output() {
        let out = output_with_timeout(
            Command::new("/bin/sh").args(["-c", "echo out; echo err >&2; exit 3"]),
            Duration::from_secs(10),
        )
        .unwrap();
        assert_eq!(out.status.code(), Some(3));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "out");
        assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "err");
    }

    #[test]
    fn hung_command_is_killed_at_the_limit() {
        let started = Instant::now();
        let r = output_with_timeout(
            Command::new("/bin/sh").args(["-c", "exec sleep 30"]),
            Duration::from_millis(300),
        );
        assert!(matches!(r, Err(RunError::TimedOut(_))), "{r:?}");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "시간 제한을 넘겨 기다렸다: {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn missing_tool_is_a_spawn_error() {
        let r = output_with_timeout(
            &mut Command::new("/nonexistent/cview-tool"),
            Duration::from_secs(1),
        );
        assert!(matches!(r, Err(RunError::Spawn(_))), "{r:?}");
    }
}

# 몯동화,몯쫀쿠,모듀토메이션,모듀메이션 · Modutomation (`modu`)

**모듀토메이션**, **몯동화**, **몯쫀쿠**는 모두 모듀메이션을 가리킵니다.

<p align="center">
  <a href="https://all.adot.ai/"><img src="adot.webp" alt="모두의 AI 에이닷올(A.ll) 로고" width="30%"></a>
  <a href="https://eeumcube.daum.net/"><img src="eeum.webp" alt="모두의 AI 이음큐브 로고" width="32%"></a>
  <a href="https://ai4all.kakao.com/"><img src="talktalk.webp" alt="카카오 톡톡박사 캐릭터와 서비스 소개" width="32%"></a>
</p>

대한민국 ‘모두의 AI’ 3사 서비스 — **SKT 에이닷올 (`all.adot.ai`)**, **KT/다음 이음큐브 (`eeumcube.daum.net`)**, **카카오 톡톡박사 (`ai4all.kakao.com`)** — 를 하나로 통합한 **OpenAI 호환 2api 게이트웨이 · MCP 서버 · 고도화된 세션 컨텍스트 엔진 · 사용자 하네스 세션 자동 기록/임포트** 스위트입니다.

---

## 핵심 아키텍처

1. **통합 2api HTTP 게이트웨이 (`src/gateway/`)**
   - `POST /v1/chat/completions` (스트리밍 SSE, `stream_options.include_usage`, `models` 폴백 배열, `provider.order`, `reasoning_effort`, Tool Calling 브리지, JSON Mode, `stop` 시퀀스)
   - `POST /v1/responses` (OpenAI Responses API + `previous_response_id` SQLite 연계)
   - `POST /v1/audio/speech` (무료 NC 바르코 한국어 TTS 5종: `mina`, `marceline`, `leila`, `lucas`, `mathias`)
   - `POST /v1/compare` (3사 병렬 비교), `GET /v1/trends` (다음 실시간 트렌드), `GET /v1/models`
   - 로컬 Web Studio UI (`GET /`, `GET /dashboard`)

2. **지속적 세션 & 컨텍스트 연속성 엔진 (`src/session/`)**
   - **SQLite WAL + FTS5** (`modutomation.sqlite`): 재시작 후에도 대화 이력, 프로바이더 바인딩, 요약, 검색 인덱스 영구 보존
   - **4단계 세션 해석**: 명시적 `session_id` → `previous_response_id` → Transcript SHA-256 프리픽스 + **편집/재생성 감지 시 자동 분기(auto-branch)** → 신규 세션
   - **동적 컨텍스트 컴파일러 (`delta` / `rehydrate` / `compacted_window` / `fresh`)**:
     - 동일 프로바이더 연속 턴은 `delta`로 최소 전송
     - 프로바이더 폴백·전환이나 상위 세션 만료(404/410) 시 `rehydrate` / `compacted_window`로 자동 전환해 대화 맥락 유지
     - 원자적 `tool_calls` + `tool` 결과 그룹을 깨지 않는 토큰 예산 슬라이딩 윈도우
   - **구조화 워킹 메모리 압축**: `compactAfterTurns` 초과 시 목표·결정·경로/URL·후속 항목 추출 및 턴 요약 압축

3. **사용자 하네스 세션 자동 기록 & 임포트 (`src/harness/`)**
   - 대화가 끝날 때마다 Secret Shield 마스킹을 거쳐 설치된 사용자 하네스의 네이티브 JSONL 포맷으로 자동 기록 (외부 기존 세션 파일은 절대 수정하지 않고 Modutomation 전용 세션 파일만 생성/추가):
     - **OMP / Senpi / Pi** (`~/.omp/agent/sessions/<encoded-cwd>/*.jsonl`)
     - **Codex CLI** (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`)
     - **Claude Code** (`~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`)
     - **Modu JSONL** (`<configDir>/sessions/<sessionId>.jsonl`)
   - `modu session import <platform> <file_path>`로 기존 OMP/Codex/Claude 세션을 Modutomation으로 임포트 가능

4. **MCP 서버 (`stdio` + Streamable HTTP `/mcp`) & 1클릭 클라이언트 등록 (`src/mcp/`)**
   - 12종 MCP 도구 (`modu_chat`, `modu_compare`, `modu_models`, `modu_trend`, `modu_tts`, `modu_session_*`, `modu_harness_status`, `modu_adot_notes`)
   - `modu connect <client>` 지원: `omp` (agent + skill 마크다운 포함), `codex` (`config.toml`), `claude-code`, `claude-desktop`, `cursor`, `gemini-cli`, `antigravity`

5. **에이전트 네이티브 `2cli` (`CLI-Anything`) & Bot Hub 로컬 게이트웨이 계약**
   - `modu install-cli`: `~/.local/bin/modu` · `modutomation` 전역 실행 심 설치 (`--bin-dir`, `--uninstall`)
   - `modu ask [prompt]` (`stdin` 파이프, `-f <file>` 다중 파일 첨부, `--json`, `--no-fallback`, `-o <file>`)
   - `modu repl` (`/model`, `/mode`, `/branch`, `/compact`, `/compare`, `/trend`, `/tts`, `/status`)
   - `modu status [--json]`, `modu cmd [--json] "<의도>"` (읽기 전용 명령어 추천), 시맨틱 종료 코드 (`0`/`1`/`2`/`3`/`4`/`5`)
   - `GET /v1/capabilities`, `GET /v1/pool`, `Idempotency-Key` SQLite 멱등성 재생(`recorded`/`replayed`/`unknown`), `X-Modutomation-Account` 단일 프로바이더 핀닝 & `owner.key` (`0600`) 인증 지원 (`bothub` 연동 호환)

---

## Bot Hub와 함께 설치하기

Bot Hub 1.7.0 이상 통합 ZIP의 `bothub` 폴더에서 `python3 -B bothub.py setup --start`를 실행하세요. 이 명령은 모듀메이션을 포함한 일곱 제품을 준비합니다. 따로 `modu install-cli`를 실행할 필요는 없습니다. 허브를 실행한 채 다른 터미널에서 `python3 -B bothub.py doctor --only modu`로 공급자별 상태를 확인하세요.

- 기본 주소는 `http://127.0.0.1:8790`입니다. 허브는 `$BOTHUB_HOME/gateways/modu`에 전용 설정과 세션을 보관합니다. 이 인스턴스는 다른 개발 도구에 대화를 자동 기록하지 않습니다. 독립 실행 환경은 기존 설정을 사용합니다.
- 허브는 요청마다 `adot`, `eeum`, `talktalk` 중 한 곳을 지정합니다. 선택한 곳에 문제가 생겨도 다른 곳으로 같은 요청을 보내지 않습니다. 실제 서비스 이용 가능 여부는 각 서비스 로그인과 정책에 따릅니다.
- 재시도할 때는 비스트리밍 `POST /v1/chat/completions`에 원래의 `Idempotency-Key`와 동일한 입력을 사용하세요. 전송 결과를 확인할 수 없으면 `409 unknown_delivery`로 보류합니다. 계정과 요청을 먼저 확인하세요. 스트리밍과 `/v1/responses`는 이 키를 지원하지 않으며 키가 있으면 전송 전에 거절합니다.
- 버전을 바꿀 때는 실행 중인 인스턴스를 중지하고 새 폴더에 압축을 푸세요. 기존 `modu`가 다른 실행 파일을 가리키면 설치를 중단합니다. 이전 버전의 설치 명령으로 기존 바로가기를 제거하거나 별도 `--bin-dir`을 선택하세요.

## 독립 실행 (Bun 1.4 이상)

```bash
bun install --frozen-lockfile --ignore-scripts

# 전역 2cli 명령 설치 (~/.local/bin/modu)
bun run start install-cli --json

# 상태 진단
bun run start status --json
bun run doctor

# 단일 질문 / 파이프 / 파일 첨부 (세션 SQLite + 하네스 JSONL 자동 기록)
bun run start "오늘 서울 날씨와 주요 기술 뉴스 요약해줘"
git diff | bun run start ask -f src/cli.ts --json "변경 요약해줘"

# 로컬 게이트웨이 + Web Studio + Streamable HTTP MCP 실행
bun run start auth init-key
bun run serve --port 8790

# 1클릭 MCP 클라이언트 등록
bun run connect omp
bun run connect codex
bun run connect claude-code
```

### Windows (PowerShell 5.1·7 또는 명령 프롬프트)

[Bun](https://bun.sh/)을 설치하고 새 터미널에서 저장소 폴더로 이동합니다. 아래 세 명령은 두 셸에서 같습니다.

```powershell
bun install --frozen-lockfile --ignore-scripts
bun run start install-cli --json
bun run start auth init-key
```

PowerShell에서 현재 터미널의 검색 경로를 추가하고 실행합니다. 파이프를 쓸 때는 보내는 쪽과 받는 쪽의 인코딩을 모두 UTF-8로 맞춥니다.

```powershell
$env:Path = (Join-Path $env:USERPROFILE '.local\bin') + ';' + $env:Path
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
modu --help
modutomation status --json
modu serve
```

명령 프롬프트에서는 다음과 같이 실행합니다.

```bat
set "PATH=%USERPROFILE%\.local\bin;%PATH%"
modu --help
modutomation status --json
modu serve
```

- Windows에서 실행 명령을 설치할 폴더 이름에 `%이름%`이 들어가면 PowerShell이 변수로 해석합니다. 이 경우 `bun run start install-cli --bin-dir <다른 폴더>`로 변경하고 해당 폴더를 Path에 추가하세요.
- Windows의 `.cmd` 명령에 `%TEMP%` 같은 문구를 인수로 넘기면 `cmd.exe`가 실제 환경 변수 값으로 바꿀 수 있습니다. 문구를 그대로 보내려면 저장소 폴더에서 PowerShell로 `bun .\src\cli.ts ask '%TEMP%의 의미는?'`을 실행하세요. 여러 줄이나 특수문자가 섞인 질문은 UTF-8 표준 입력으로 `bun .\src\cli.ts ask -`에 전달하세요.
- 서버는 Ctrl+C로 종료합니다. 두 명령은 Bun과 이 저장소가 필요합니다. 새 터미널에서도 쓰려면 사용자 환경 변수 편집 창에서 `%USERPROFILE%\.local\bin`을 Path에 추가하세요. 제거하려면 저장소에서 `bun run start install-cli --uninstall`을 실행합니다.
- 기본 키는 `%APPDATA%\modutomation\owner.key`에 있습니다. 설정·쿠키·SQLite 파일은 사용자 전용 권한으로 생성합니다. 다른 사용자가 접근할 수 있는 폴더나 연결 지점은 거부합니다. 권한 오류가 나면 PowerShell에서 `bun run start --config-dir (Join-Path $env:APPDATA 'modutomation-private') auth init-key`로 새 NTFS 폴더를 만들고 서버에도 같은 `--config-dir`을 지정하세요. 노출된 키와 쿠키는 폐기하고 다시 발급하세요.
- 선택 기능인 대화 기록기는 `%USERPROFILE%\.local\bin`의 `omation-memory.ts`를 Bun으로 실행할 수 있습니다. `OMATION_MEMORY_WRITER`에 신뢰하는 기록기의 절대 경로를 지정하거나 `off`로 끌 수 있습니다.

하네스 경로는 [OMP의 임시·홈·절대 경로 구분](https://github.com/can1357/oh-my-pi/blob/b417d79affbf235aa9f04d7e10bb83f5f01bda0a/packages/coding-agent/src/session/session-paths.ts#L92-L176), [Pi](https://github.com/badlogic/pi-mono/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/coding-agent/src/core/session-manager.ts#L592-L596)와 [Senpi의 절대 경로 규칙](https://github.com/code-yeongyu/senpi/blob/2de8007dbdf16000a7dd8b53b0018e89a03f2943/packages/coding-agent/src/core/session-manager.ts#L1132-L1137), [Codex CLI의 현지 날짜](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/rollout/src/recorder.rs#L1884-L1900), [Claude Agent SDK의 프로젝트 이름 규칙](https://github.com/anthropics/claude-agent-sdk-python/blob/6194733ee06e0a032d1c34afaafe0363d23aeb1e/src/claude_agent_sdk/_internal/sessions.py#L76-L159)을 따릅니다. 기존 세션은 최초 기록 위치에 이어 씁니다.

### Studio 연결

브라우저에서 `http://127.0.0.1:8790`을 열고 로컬 API 키를 입력하세요. 독립 설치의 기본 파일은 `~/.config/modutomation/owner.key`이며, Bot Hub로 설치했다면 `~/.bothub/gateways/modu/owner.key`입니다. 사용자 지정 폴더나 별도 API 키를 설정했다면 그 게이트웨이의 값을 사용하세요. 입력한 키는 탭 메모리에서만 사용합니다. 사용을 마치면 **잠그기**를 누르세요.

### 카카오 톡톡박사 쿠키 등록 (선택)

에이닷올과 이음큐브는 무로그인 익명 세션으로 즉시 동작합니다. 카카오 톡톡박사를 함께 쓰려면 브라우저에서 `ai4all.kakao.com` 로그인 후 DevTools에서 `Copy as cURL`을 복사해 등록합니다.

```bash
bun run start auth import-curl talktalk --raw "curl ... -H 'cookie: ...'"
```

---

## 검증 및 품질 게이트

```bash
bun run check   # oxlint --type-aware --deny-warnings + oxfmt --check + tsc --noEmit + bun test
```

> ⚠️ **면책 조항**: 비공식 오픈소스 프로젝트이며 SK텔레콤·KT·다음·카카오와 공식 제휴 관계가 아닙니다. 각 서비스 약관 범위 내에서 개인 개발·연구 목적으로 사용하세요.

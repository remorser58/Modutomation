# Modutomation (`modu`)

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

## 빠른 시작

```bash
bun install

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

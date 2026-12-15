export type ReplIo = {
  readonly readLine: () => Promise<string | null>;
  readonly writeOut: (text: string) => void;
  readonly writeErr: (text: string) => void;
};

export const REPL_HELP = `Commands:
  /help               이 도움말 출력
  /model [id]         현재 모델 확인 또는 변경
  /mode [mode]        리서치 모드 변경 (auto|speed|balanced|quality)
  /session            현재 세션 ID 출력
  /new                새 세션으로 전환
  /branch [title]     현재 세션 분기 생성
  /compact            현재 세션 요약 압축
  /compare <prompt>   3사 병렬 비교
  /trend              다음 실시간 트렌드 조회
  /tts <text>         output.mp3 음성 생성
  /status             프로바이더 상태 조회
  /exit | /quit       종료
`;

export function createDefaultReplIo(): ReplIo {
  const stdin = process.stdin;
  stdin.setEncoding("utf8");
  const buffer: string[] = [];
  const waiters: Array<(line: string | null) => void> = [];
  let pending = "";
  let ended = false;

  const flush = (): void => {
    while (waiters.length > 0) {
      if (buffer.length > 0) {
        const resolveNext = waiters.shift();
        const item = buffer.shift();
        resolveNext?.(item ?? null);
      } else if (ended) {
        const resolveNext = waiters.shift();
        resolveNext?.(null);
      } else {
        break;
      }
    }
  };

  stdin.on("data", (chunk: string | Buffer) => {
    pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      buffer.push(line);
    }
    flush();
  });
  stdin.on("end", () => {
    if (pending.length > 0) {
      buffer.push(pending);
      pending = "";
    }
    ended = true;
    flush();
  });

  return {
    readLine: (): Promise<string | null> => {
      if (buffer.length > 0) {
        const next = buffer.shift();
        return Promise.resolve(next ?? null);
      }
      if (ended) {
        return Promise.resolve(null);
      }
      return new Promise((resolveLine) => {
        waiters.push(resolveLine);
      });
    },
    writeOut: (text: string): void => {
      process.stdout.write(text);
    },
    writeErr: (text: string): void => {
      process.stderr.write(text);
    },
  };
}

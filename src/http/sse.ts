export type SseEvent = {
  readonly event: string;
  readonly data: string;
  readonly id?: string | undefined;
};

async function cancelReaderSafely(reader: { readonly cancel: () => Promise<void> }): Promise<void> {
  try {
    await reader.cancel();
  } catch (err) {
    if (err instanceof Error) {
      return;
    }
    throw err;
  }
}

export async function parseSseStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent = "";
  let currentId: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): void => {
    if (dataLines.length === 0) {
      currentEvent = "";
      return;
    }
    onEvent({
      event: currentEvent,
      data: dataLines.join("\n"),
      ...(currentId !== undefined ? { id: currentId } : {}),
    });
    currentEvent = "";
    dataLines = [];
  };

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flushEvent();
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim();
      return;
    }
    if (line.startsWith("id:")) {
      currentId = line.slice(3).trim();
      return;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        break;
      }
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      processLine(buffer);
    }
    flushEvent();
  } finally {
    await cancelReaderSafely(reader);
  }
}

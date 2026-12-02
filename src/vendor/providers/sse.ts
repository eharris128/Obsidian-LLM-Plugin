// Server-sent events (the `text/event-stream` format streaming APIs use), parsed from text
// chunks that may split anywhere, including in the middle of a line or of `\r\n`.

export interface SseEvent {
  /** The `event:` field, when present. */
  event?: string;
  /** All `data:` lines of the event, joined with `\n`. */
  data: string;
}

export async function* parseSse(chunks: AsyncIterable<string>): AsyncGenerator<SseEvent> {
  let buffer = "";
  let data: string[] = [];
  let event: string | undefined;
  let hasData = false;

  const dispatch = (): SseEvent | undefined => {
    const out = hasData
      ? { data: data.join("\n"), ...(event !== undefined ? { event } : {}) }
      : undefined;
    data = [];
    event = undefined;
    hasData = false;
    return out;
  };

  function* lines(final: boolean): Generator<string> {
    while (true) {
      const match = /\r\n|\r|\n/.exec(buffer);
      if (!match) break;
      // A trailing "\r" might be the first half of "\r\n": wait for the next chunk.
      if (match[0] === "\r" && match.index === buffer.length - 1 && !final) break;
      yield buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
    }
    if (final && buffer !== "") {
      yield buffer;
      buffer = "";
    }
  }

  function* handle(line: string): Generator<SseEvent> {
    if (line === "") {
      const out = dispatch();
      if (out) yield out;
      return;
    }
    if (line.startsWith(":")) return; // comment, for example OpenRouter's keep-alives
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      data.push(value);
      hasData = true;
    } else if (field === "event") {
      event = value;
    }
  }

  for await (const chunk of chunks) {
    buffer += chunk;
    for (const line of lines(false)) yield* handle(line);
  }
  for (const line of lines(true)) yield* handle(line);
  // Some servers end the stream without a final blank line.
  const out = dispatch();
  if (out) yield out;
}

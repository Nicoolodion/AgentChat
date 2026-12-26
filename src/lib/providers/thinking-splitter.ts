/**
 * Streaming reasoning splitters.
 *
 * ThinkingSplitter reroutes XML-tag-wrapped reasoning (`<thinking>…`) from the
 * visible content channel to the reasoning channel. SentinelThinkingSplitter
 * handles providers that wrap private reasoning in invisible sentinel code
 * points instead of tags. Shared by the web orchestrator and the native
 * inference gateway so both classify reasoning identically.
 */

/**
 * Streaming splitter that detects "thinking" tags the model sometimes wraps
 * its private reasoning in — `<thinking>…</thinking>`, `<thought>`,
 * `<reasoning>`, `<reflection>`, `<analysis>`, `<inner_thought>`,
 * `<reasoning_content>`, `<scratchpad>` — and reroutes the wrapped text to
 * the reasoning channel (without the tags) instead of letting it leak into
 * visible content.
 *
 * It is streaming-safe: an opening or closing tag split across deltas is
 * held back until enough text arrives to decide.
 */
export class ThinkingSplitter {
  private buf = "";
  private inThinking = false;
  private openTag = "";

  constructor(
    private onContent: (text: string) => void,
    private onReasoning: (text: string) => void,
  ) {}

  private static OPEN_TAG_RE =
    /<(thinking|thought|think|reasoning|reflection|analysis|inner_thought|reasoning_content|scratchpad)\b[^>]*>/i;

  push(text: string): void {
    this.buf += text;
    this.drain();
  }

  flush(): void {
    if (this.inThinking) {
      // Unterminated thinking block — keep its content as reasoning.
      if (this.buf) this.onReasoning(this.buf);
    } else if (this.buf) {
      this.onContent(this.buf);
    }
    this.buf = "";
    this.inThinking = false;
    this.openTag = "";
  }

  private drain(): void {
    while (this.buf) {
      if (this.inThinking) {
        // Look for the matching closing tag.
        const closeRe = new RegExp(`</${this.openTag}\\s*>`, "i");
        const m = this.buf.match(closeRe);
        if (m && m.index !== undefined) {
          const inner = this.buf.slice(0, m.index);
          if (inner) this.onReasoning(inner);
          this.buf = this.buf.slice(m.index + m[0].length);
          this.inThinking = false;
          this.openTag = "";
          continue;
        }
        // No close tag yet. Hold back a small suffix that might be the start
        // of `</thinking>` so we don't emit it as reasoning prematurely.
        if (this.buf.length > 12) {
          const safe = this.buf.length - 12;
          this.onReasoning(this.buf.slice(0, safe));
          this.buf = this.buf.slice(safe);
        }
        return;
      }
      // Not in a thinking block: scan for an opening tag.
      const m = this.buf.match(ThinkingSplitter.OPEN_TAG_RE);
      if (m && m.index !== undefined) {
        if (m.index > 0) this.onContent(this.buf.slice(0, m.index));
        this.buf = this.buf.slice(m.index + m[0].length);
        this.inThinking = true;
        this.openTag = m[1]!.toLowerCase();
        continue;
      }
      // No full opening tag found. The tail of `buf` might be a partial tag
      // (`<thi…`) that could become a thinking tag once more deltas arrive.
      // Hold back from the last `<` (within a reasonable window) and emit the
      // safe prefix as content.
      const lt = this.buf.lastIndexOf("<");
      if (lt >= 0 && lt > this.buf.length - 24) {
        if (lt > 0) {
          this.onContent(this.buf.slice(0, lt));
          this.buf = this.buf.slice(lt);
        }
        return; // wait for more
      }
      this.onContent(this.buf);
      this.buf = "";
    }
  }
}

/**
 * Streaming splitter that handles models (e.g. Neuralwatt's Kimi reasoning
 * variants) which wrap their private reasoning in *invisible sentinel*
 * characters rather than readable XML tags. Such sentinels are control,
 * format, private-use, tag, or "special" code points that never appear in
 * normal prose. A run of them acts as a toggle boundary between reasoning and
 * visible content.
 *
 * It is conservative: it only "arms" when the turn *leads* with a sentinel
 * (within the first few characters), which is exactly the leak signature. A
 * clean answer that merely contains a stray invisible character somewhere in
 * the middle never arms, so it is passed through untouched. Variation
 * selectors, zero-width joiners and whitespace are excluded so ordinary text
 * and emoji are never mistaken for sentinels.
 *
 * Streaming-safe: a trailing lone high surrogate (the first half of an astral
 * sentinel split across deltas) is held back. A pathological run without a
 * closing sentinel trips a desync guard so the rest is flushed as content
 * rather than swallowing the entire answer into reasoning.
 */
export class SentinelThinkingSplitter {
  private buf = "";
  private inThinking = false;
  private armed = false;
  private decided = false;
  private desynced = false;
  private blockLen = 0;
  private static readonly HEAD = 4;
  private static readonly MAX_BLOCK = 8000;

  constructor(
    private onContent: (text: string) => void,
    private onReasoning: (text: string) => void,
  ) {}

  push(text: string): void {
    if (this.buf.length === 0 && this.decided && !this.armed) {
      this.onContent(text);
      return;
    }
    this.buf += text;
    this.drain();
  }

  flush(): void {
    if (!this.buf) return;
    if (this.decided && !this.armed) {
      this.onContent(this.buf);
    } else if (this.inThinking && this.armed && !this.desynced) {
      this.onReasoning(this.buf);
    } else {
      this.onContent(this.buf);
    }
    this.buf = "";
  }

  private drain(): void {
    while (this.buf) {
      if (!this.decided) {
        const idx = SentinelThinkingSplitter.nextSentinelIndex(this.buf);
        if (idx === -1) {
          if (this.buf.length <= SentinelThinkingSplitter.HEAD) return; // wait
          this.decided = true;
          this.armed = false;
          this.onContent(this.buf);
          this.buf = "";
          return;
        }
        if (idx > SentinelThinkingSplitter.HEAD) {
          this.decided = true;
          this.armed = false;
          this.onContent(this.buf);
          this.buf = "";
          return;
        }
        if (idx > 0) {
          this.onContent(this.buf.slice(0, idx));
          this.buf = this.buf.slice(idx);
        }
        this.decided = true;
        this.armed = true;
      }

      const idx = SentinelThinkingSplitter.nextSentinelIndex(this.buf);
      if (idx === -1) {
        this.emitHold();
        return;
      }
      if (idx > 0) {
        this.emit(this.buf.slice(0, idx));
        this.buf = this.buf.slice(idx);
      }
      const consumed = SentinelThinkingSplitter.consumeSentinelRun(this.buf);
      this.buf = this.buf.slice(consumed);
      if (!this.desynced && this.armed) {
        this.inThinking = !this.inThinking;
        this.blockLen = 0;
      }
    }
  }

  private emitHold(): void {
    let safe = this.buf.length;
    const last = this.buf.charCodeAt(safe - 1);
    if (last >= 0xd800 && last <= 0xdbff) safe -= 1;
    if (safe > 0) this.emit(this.buf.slice(0, safe));
    this.buf = this.buf.slice(safe);
  }

  private emit(text: string): void {
    if (!text) return;
    if (this.inThinking && this.armed && !this.desynced) {
      this.onReasoning(text);
      this.blockLen += text.length;
      if (this.blockLen > SentinelThinkingSplitter.MAX_BLOCK) this.desynced = true;
    } else {
      this.onContent(text);
    }
  }

  private static nextSentinelIndex(s: string): number {
    for (let i = 0; i < s.length; ) {
      const cp = s.codePointAt(i)!;
      if (SentinelThinkingSplitter.isSentinel(cp)) return i;
      i += cp > 0xffff ? 2 : 1;
    }
    return -1;
  }

  private static consumeSentinelRun(s: string): number {
    let i = 0;
    while (i < s.length) {
      const cp = s.codePointAt(i)!;
      if (!SentinelThinkingSplitter.isSentinel(cp)) break;
      i += cp > 0xffff ? 2 : 1;
    }
    return i;
  }

  private static isSentinel(cp: number): boolean {
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x20) return false;
    if (cp === 0x200c || cp === 0x200d) return false;
    if (cp >= 0xfe00 && cp <= 0xfe0f) return false;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true;
    if (cp >= 0x200b && cp <= 0x200f) return true;
    if (cp >= 0x2060 && cp <= 0x2069) return true;
    if (cp === 0xfeff) return true;
    if (cp >= 0xe000 && cp <= 0xf8ff) return true;
    if (cp >= 0xf0000 && cp <= 0xffffd) return true;
    if (cp >= 0x100000 && cp <= 0x10fffd) return true;
    if (cp === 0xe0001 || (cp >= 0xe0020 && cp <= 0xe007f)) return true;
    if (cp >= 0xfff9 && cp <= 0xfffb) return true;
    return false;
  }
}

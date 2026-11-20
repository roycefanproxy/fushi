// The terminal the `fushi` command talks to (T15): output lines, questions, the hidden secret prompt and
// Ctrl+C. Commands take an `Io`, so tests drive them without a terminal.
import { createInterface } from "node:readline";

export interface Io {
  /** One line to stdout. */
  out(line: string): void;
  /** Text to stdout as it comes (streamed replies), no newline added. */
  write(text: string): void;
  /** One line to stderr. */
  err(line: string): void;
  /** stdin and stdout are a terminal: questions can be asked. */
  readonly interactive: boolean;
  /** Asks on the terminal; the answer line, or undefined on Ctrl+C or end of input. */
  ask(question: string): Promise<string | undefined>;
  /**
   * A secret value: typed with echo off on a terminal (after `prompt`), or one line read from a pipe. The
   * line without its newline; undefined on Ctrl+C or end of input before anything.
   */
  secret(prompt: string): Promise<string | undefined>;
  /** Resolves on the next Ctrl+C (a follow ends; the session doesn't). */
  interrupted(): Promise<void>;
  now(): Date;
}

/** The process's own terminal. */
export function terminalIo(): Io {
  const stdin = process.stdin;
  const interactive = stdin.isTTY === true && process.stdout.isTTY === true;
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    write: (text) => process.stdout.write(text),
    err: (line) => process.stderr.write(`${line}\n`),
    interactive,
    ask: (question) =>
      new Promise((resolve) => {
        const rl = createInterface({ input: stdin, output: process.stdout });
        let done = false;
        const finish = (v: string | undefined) => {
          if (done) return;
          done = true;
          rl.close();
          resolve(v);
        };
        rl.on("SIGINT", () => {
          process.stdout.write("\n");
          finish(undefined);
        });
        rl.on("close", () => finish(undefined));
        rl.question(question, (answer) => finish(answer));
      }),
    secret: (prompt) => (stdin.isTTY === true ? hiddenLine(prompt) : pipedLine()),
    interrupted: () => new Promise((resolve) => process.once("SIGINT", () => resolve())),
    now: () => new Date(),
  };
}

/** Reads one line with echo off: raw mode, nothing written back but the prompt and a final newline. */
function hiddenLine(prompt: string): Promise<string | undefined> {
  const stdin = process.stdin;
  process.stdout.write(`${prompt} `);
  return new Promise((resolve) => {
    let value = "";
    const end = (v: string | undefined) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      resolve(v);
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return end(value);
        if (ch === "\u0003") return end(undefined); // Ctrl+C
        if (ch === "\u0004") return end(value === "" ? undefined : value); // Ctrl+D
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

/** Reads the first line of a pipe; the rest is left unread. */
function pipedLine(): Promise<string | undefined> {
  const stdin = process.stdin;
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      stdin.off("data", onData);
      stdin.off("end", finish);
      stdin.pause();
      const text = Buffer.concat(parts).toString("utf8");
      const nl = text.indexOf("\n");
      const line = (nl < 0 ? text : text.slice(0, nl)).replace(/\r$/, "");
      resolve(text === "" ? undefined : line);
    };
    const onData = (chunk: Buffer) => {
      parts.push(chunk);
      if (chunk.includes(0x0a)) finish();
    };
    stdin.on("data", onData);
    stdin.on("end", finish);
    stdin.resume();
  });
}

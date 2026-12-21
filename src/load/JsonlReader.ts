import { createReadStream } from "node:fs";
import { createInterface } from "node:readline/promises";
import { readFile } from "node:fs/promises";

export async function readJsonl<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8");
  const records: T[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line) continue;
    try {
      records.push(JSON.parse(line) as T);
    } catch (cause) {
      throw new Error(`Invalid JSONL in ${path} at line ${index + 1}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  return records;
}

export async function* streamJsonl<T>(path: string): AsyncGenerator<T> {
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      lineNumber += 1;
      if (!line.trim()) continue;
      let record: T;
      try {
        record = JSON.parse(line) as T;
      } catch (cause) {
        throw new Error(`Invalid JSONL in ${path} at line ${lineNumber}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      yield record;
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

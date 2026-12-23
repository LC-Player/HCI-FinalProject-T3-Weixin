import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

export class StateWriteError extends Error {
  constructor(cause) {
    super(`Gateway state write failed: ${cause.message}`, { cause });
  }
}

export async function saveFile(path, value) {
  const contents = JSON.stringify(value, null, 2);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export class StateStore {
  constructor(state, write) {
    this.state = state;
    this.write = write;
    this.persisted = structuredClone(state);
    this.tail = Promise.resolve();
  }

  async save() {
    const snapshot = structuredClone(this.state);
    try {
      await this.write(snapshot);
      this.persisted = snapshot;
    } catch (error) {
      throw new StateWriteError(error);
    }
  }

  run(operation) {
    const result = this.tail.then(async () => {
      try {
        return await operation();
      } catch (error) {
        Object.assign(this.state, structuredClone(this.persisted));
        throw error;
      }
    });
    this.tail = result.catch(() => {});
    return result;
  }
}

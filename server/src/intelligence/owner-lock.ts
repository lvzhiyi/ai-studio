import { Injectable } from '@nestjs/common';

@Injectable()
export class OwnerLock {
  private readonly queues = new Map<string, Promise<unknown>>();

  /**
   * 按 owner 串行化异步/同步临界区，避免同一用户状态并发读改写互相覆盖。
   */
  async run<T>(owner: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.queues.get(owner) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.queues.set(owner, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(owner) === tail) {
        this.queues.delete(owner);
      }
    }
  }
}

export const defaultOwnerLock = new OwnerLock();

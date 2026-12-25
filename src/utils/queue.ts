/** Single-producer/single-consumer queue. `put` applies backpressure, `push` does not. */
export class AsyncQueue<T> {
  private readonly items: T[] = [];
  private waiters: (() => void)[] = [];
  private closed = false;
  private failure: unknown;

  constructor(private readonly limit = Infinity) {}

  private wake(): void {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  private changed(): Promise<void> {
    return new Promise(resolve => this.waiters.push(resolve));
  }

  /** Add an item now, ignoring the limit. Items added after `close` are dropped. */
  push(item: T): void {
    if (this.closed) return;
    this.items.push(item);
    this.wake();
  }

  /** Add an item once the queue has room. */
  async put(item: T): Promise<void> {
    while (this.items.length >= this.limit && !this.closed) await this.changed();
    this.push(item);
  }

  /** End the queue. Items already queued are still delivered, then `failure` is thrown if given. */
  close(failure?: unknown): void {
    this.closed = true;
    this.failure ??= failure;
    this.wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    while (true) {
      if (this.items.length) {
        const item = this.items.shift()!;
        this.wake();
        yield item;
      } else if (this.closed) {
        if (this.failure) throw this.failure;
        return;
      } else {
        await this.changed();
      }
    }
  }
}

import { AppError } from '../utils/errors.js';

/** Settings streams share one serial database lane so fan-out cannot occupy both
 * admin connections. Admission bounds the number of producers; per-socket dirty
 * flags coalesce repeated notifications while a read is pending. */
export class SettingsStreamQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  constructor(private readonly maxPending = 256) {}
  run<T>(work: () => Promise<T>): Promise<T> {
    if (this.pending >= this.maxPending) {
      return Promise.reject(new AppError('SERVICE_UNAVAILABLE', 503, 'SETTINGS_STREAM_BUSY'));
    }
    this.pending += 1;
    const result = this.tail.then(work, work).finally(() => { this.pending -= 1; });
    this.tail = result.catch(() => {});
    return result;
  }
}

import type { ServerResponse } from "node:http";

export interface SseWriter {
  /** True while the socket has not drained. The heartbeat counts its ticks then. */
  readonly isBlocked: boolean;
  /** A live frame. While the socket is blocked it counts against the pending-bytes cap. */
  write(frame: string): void;
  /**
   * Frames taken from the bus buffer. They are already in memory and bounded by the bus caps,
   * so they queue past the pending-bytes cap and are sent as the socket drains.
   */
  writeReplay(frames: readonly string[]): void;
  /** Ends the response once everything queued has been written. */
  end(): void;
}

interface QueuedFrame {
  readonly frame: string;
  /** Bytes counted against the cap: 0 for a replay frame. */
  readonly countedBytes: number;
}

/**
 * Writes frames to a response and respects backpressure. A slow client gets a bounded queue of
 * live frames. Past the bound the response is destroyed, and the client resumes with
 * Last-Event-ID. A destroyed response emits `close`, which is where the owner cleans up.
 */
export function createSseWriter(raw: ServerResponse, maxPendingBytes: number): SseWriter {
  const queue: QueuedFrame[] = [];
  let pendingBytes = 0;
  let blocked = false;
  let endRequested = false;

  const isOpen = (): boolean => !raw.writableEnded && !raw.destroyed;

  /** Returns whether the socket accepted more data. */
  function writeToSocket(frame: string): boolean {
    try {
      return raw.write(frame);
    } catch {
      // The socket is already gone. `close` follows and triggers the cleanup.
      raw.destroy();
      return false;
    }
  }

  function endWhenDrained(): void {
    if (endRequested && !blocked && queue.length === 0 && isOpen()) {
      raw.end();
    }
  }

  function flush(): void {
    blocked = false;
    while (isOpen()) {
      const queued = queue.shift();
      if (queued === undefined) {
        break;
      }
      pendingBytes -= queued.countedBytes;
      blocked = !writeToSocket(queued.frame);
      if (blocked) {
        break;
      }
    }
    endWhenDrained();
  }

  function send(frame: string, isReplay: boolean): void {
    if (endRequested || !isOpen()) {
      return;
    }
    if (!blocked) {
      blocked = !writeToSocket(frame);
      return;
    }
    const countedBytes = isReplay ? 0 : Buffer.byteLength(frame);
    if (pendingBytes + countedBytes > maxPendingBytes) {
      raw.destroy();
      return;
    }
    queue.push({ frame, countedBytes });
    pendingBytes += countedBytes;
  }

  raw.on("drain", flush);

  return {
    get isBlocked() {
      return blocked;
    },
    write(frame) {
      send(frame, false);
    },
    writeReplay(frames) {
      for (const frame of frames) {
        send(frame, true);
      }
    },
    end() {
      endRequested = true;
      endWhenDrained();
    },
  };
}

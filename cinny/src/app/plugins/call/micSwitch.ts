/**
 * A live microphone switch (device picker) waits for the device list, a native capture device or
 * getUserMedia() before it swaps the new track into the call mixer. When the call it started in
 * ended meanwhile and another call runs, the swap must not hit the other call's microphone; when
 * a newer switch started, the older one must not win either.
 *
 * A switch takes a ticket with the mixes that ran when it started. It may only change those that
 * still run, and nothing at all once a newer switch took a ticket.
 */
export type MicSwitchTicket<T> = {
  readonly seq: number;
  readonly mixes: ReadonlySet<T>;
};

export class MicSwitchGate<T> {
  private seq = 0;

  /** Starts a switch for the mixes running now; an older switch is superseded from here on. */
  public begin(running: Iterable<T>): MicSwitchTicket<T> {
    this.seq += 1;
    return { seq: this.seq, mixes: new Set(running) };
  }

  /** The mixes the switch may still change: none once it is superseded or its call ended. */
  public targets(ticket: MicSwitchTicket<T>, running: ReadonlySet<T>): T[] {
    if (ticket.seq !== this.seq) return [];
    return Array.from(ticket.mixes).filter((mix) => running.has(mix));
  }
}

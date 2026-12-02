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

  private latest?: MicSwitchTicket<T>;

  /** Starts a switch for the mixes running now; an older switch is superseded from here on. */
  public begin(running: Iterable<T>): MicSwitchTicket<T> {
    this.seq += 1;
    this.latest = { seq: this.seq, mixes: new Set(running) };
    return this.latest;
  }

  /**
   * True when a switch newer than `ticket` started for `mix` (R4). That switch decides about the
   * mix: it puts its microphone in, or, when it fails, ends the mix itself. An older recovery that
   * fails late must then not end the mix, or the newer switch would lose its new microphone.
   */
  public takenOver(ticket: MicSwitchTicket<T> | undefined, mix: T): boolean {
    if (!ticket || ticket.seq === this.seq || !this.latest) return false;
    return this.latest.mixes.has(mix);
  }

  /** The mixes the switch may still change: none once it is superseded or its call ended. */
  public targets(ticket: MicSwitchTicket<T>, running: ReadonlySet<T>): T[] {
    if (ticket.seq !== this.seq) return [];
    return Array.from(ticket.mixes).filter((mix) => running.has(mix));
  }
}

/** Allows reopening a microphone that ended a few times, not forever (a flapping device). */
export type ReopenBudget = {
  /** True when one more attempt is allowed now (and counts it). */
  take: () => boolean;
};

/** At most `max` reopen attempts within `windowMs`. */
export const createReopenBudget = (
  max = 3,
  windowMs = 10_000,
  now: () => number = Date.now
): ReopenBudget => {
  let attempts: number[] = [];
  return {
    take: () => {
      const at = now();
      attempts = attempts.filter((t) => at - t < windowMs);
      if (attempts.length >= max) return false;
      attempts.push(at);
      return true;
    },
  };
};

export type EndedMicRecovery = {
  /**
   * Opens a new microphone under the mix (preferred device, else the default). Resolves true when
   * the mix has a working source again, or nothing is left to do (its call ended, a newer switch
   * took over).
   */
  reopen: () => Promise<boolean>;
  /**
   * Ends the mixed track for real (readyState "ended") and tells the call. LiveKit then opens a
   * new microphone at once when unmuted, or at the next unmute: it re-acquires an ended track.
   */
  fail: () => void;
  /**
   * True once this recovery is no longer needed: something else already put a microphone under
   * the mix (a switch from the device menu), or the mix is gone. Checked before every failure,
   * so an old recovery never ends a mix that works again.
   */
  settled: () => boolean;
  log: (line: string) => void;
};

/**
 * The microphone under a call mix ended (device unplugged, native capture ended). The published
 * mixed track stays live, so LiveKit never notices: muted, it would not even restart at unmute and
 * the call stayed silent until rejoin. Reopen the source under the mix; if that fails, end the
 * mixed track for real so LiveKit takes over.
 *
 * Mute, full mute and push-to-talk need nothing here: LiveKit applies them to the published mixed
 * track (`enabled`), which stays the same while its source is replaced, so nothing is sent while
 * muted.
 */
export const recoverEndedMic = async (
  recovery: EndedMicRecovery,
  budget: ReopenBudget
): Promise<'reopened' | 'failed' | 'settled'> => {
  const failUnlessSettled = (why: string): 'failed' | 'settled' => {
    if (recovery.settled()) {
      recovery.log('mic mixer: the microphone was replaced meanwhile; nothing to recover');
      return 'settled';
    }
    recovery.log(why);
    recovery.fail();
    return 'failed';
  };
  if (!budget.take()) {
    return failUnlessSettled('mic mixer: the microphone keeps ending; handing it back to the call');
  }
  let ok = false;
  try {
    ok = await recovery.reopen();
  } catch (e) {
    recovery.log(
      `mic mixer: reopening the microphone failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }
  if (ok) return 'reopened';
  return failUnlessSettled('mic mixer: no microphone to reopen; handing it back to the call');
};

// Talking-to-agent session (#57): sources, release delay, safety timeout, microphone.

/** The microphone and the sound of the call the user is in. */
export type AgentMic = {
  /** The microphone state last asked for (not only once the call confirmed it). */
  isLive(): boolean;
  /**
   * Whether the call reports the microphone open. Can differ from isLive(): a mute request that
   * failed leaves the wish at "off" while the microphone still sends.
   */
  isOpen(): boolean;
  setLive(live: boolean): void;
  isDeafened(): boolean;
  /** Deafening also mutes the microphone; undeafening restores it (see CallControl.toggleSound). */
  setDeafened(deafened: boolean): void;
  /**
   * Holds the microphone while you talk to the agent: an automatic re-enable still on its way (a
   * microphone restart) must not open it in the middle of the dictation (R1).
   */
  hold?(held: boolean): void;
};

/** What happens to the call while talking to the agent: nothing, mic off, or mic and sound off. */
export type AgentMuteMode = 'off' | 'mute' | 'full';

/** Reads the stored choice. `muteMic` is the older on/off setting it replaces. */
export const parseMuteMode = (muteMode: unknown, muteMic: unknown): AgentMuteMode => {
  if (muteMode === 'off' || muteMode === 'mute' || muteMode === 'full') return muteMode;
  return muteMic === false ? 'off' : 'mute';
};

export type AgentSource = 'hotkey' | 'trigger';

export type Timers = {
  set: (run: () => void, ms: number) => number;
  clear: (id: number) => void;
};

export type AgentSessionDeps = {
  timers: Timers;
  /** current call microphone, undefined outside a (joined) call */
  getMic: () => AgentMic | undefined;
  muteMode: () => AgentMuteMode;
  onActiveChange: (active: boolean) => void;
};

/** Dictation tools still record a moment after the key is let go. */
export const RELEASE_DELAY_MS = 350;
/** Nobody dictates this long: a lost key-up or a forgotten `start` must not mute forever. */
export const MAX_ACTIVE_MS = 5 * 60 * 1000;

/**
 * Talking-to-agent session: combines the sources, mutes the microphone or deafens when it starts
 * (if wanted) and undoes that afterwards, but only when Diddy did it, it is still in place and it
 * is still the same call. Unmuting or undeafening by hand in between is respected.
 */
export class AgentVoiceSession {
  private sources = new Set<AgentSource>();

  private active = false;

  private releaseTimer?: number;

  private maxTimer?: number;

  private mutedMic?: AgentMic;

  /** Whether you wanted the microphone on when the session muted it (what stop restores). */
  private restoreLive = false;

  private deafenedCall?: AgentMic;

  /** The microphone this session holds (released at the end, also after a call change). */
  private heldMic?: AgentMic;

  private readonly deps: AgentSessionDeps;

  constructor(deps: AgentSessionDeps) {
    this.deps = deps;
  }

  public get isActive(): boolean {
    return this.active;
  }

  public set(source: AgentSource, on: boolean): void {
    if (on) this.sources.add(source);
    else this.sources.delete(source);

    if (this.sources.size > 0) {
      this.clearRelease();
      if (!this.active) this.start();
      return;
    }
    if (this.active && this.releaseTimer === undefined) {
      this.releaseTimer = this.deps.timers.set(() => {
        this.releaseTimer = undefined;
        this.stop();
      }, RELEASE_DELAY_MS);
    }
  }

  /** Ends the session right away (feature switched off, app closing, safety timeout). */
  public reset(): void {
    this.sources.clear();
    this.clearRelease();
    if (this.active) this.stop();
  }

  private start(): void {
    this.active = true;
    this.maxTimer = this.deps.timers.set(() => {
      this.maxTimer = undefined;
      this.reset();
    }, MAX_ACTIVE_MS);
    const mode = this.deps.muteMode();
    const mic = this.deps.getMic();
    if (mode !== 'off' && mic) {
      mic.hold?.(true);
      this.heldMic = mic;
    }
    if (mode === 'full' && mic && !mic.isDeafened()) {
      mic.setDeafened(true);
      this.deafenedCall = mic;
    } else if (mode === 'mute' && mic && (mic.isLive() || mic.isOpen())) {
      // Also when only the call still reports it open (an earlier mute request failed): mute
      // absolutely, so nothing you say to the agent goes into the call. Restore only your wish.
      this.restoreLive = mic.isLive();
      mic.setLive(false);
      this.mutedMic = mic;
    }
    this.deps.onActiveChange(true);
  }

  private stop(): void {
    this.active = false;
    if (this.maxTimer !== undefined) this.deps.timers.clear(this.maxTimer);
    this.maxTimer = undefined;
    const muted = this.restoreLive ? this.mutedMic : undefined;
    const deafened = this.deafenedCall;
    const held = this.heldMic;
    this.heldMic = undefined;
    this.mutedMic = undefined;
    this.restoreLive = false;
    this.deafenedCall = undefined;
    const mic = this.deps.getMic();
    // Release before the restore below: switching it on again is this session's own wish.
    held?.hold?.(false);
    // Absolute: switch on what this session switched off. Not while deafened, where an on-request
    // would lift the full mute (deafenGuard.ts); undeafening restores the microphone itself.
    if (muted && mic === muted && !mic.isLive() && !mic.isDeafened()) mic.setLive(true);
    if (deafened && mic === deafened && mic.isDeafened()) mic.setDeafened(false);
    this.deps.onActiveChange(false);
  }

  private clearRelease(): void {
    if (this.releaseTimer !== undefined) this.deps.timers.clear(this.releaseTimer);
    this.releaseTimer = undefined;
  }
}

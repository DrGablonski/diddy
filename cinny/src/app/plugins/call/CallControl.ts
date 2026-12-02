import { playCallSound } from './callSounds';
import { ClientWidgetApi } from 'matrix-widget-api';
import EventEmitter from 'events';
import { CallControlState } from './CallControlState';
import { diag } from '../diagnostics';
import { applyAudioOutput, subscribeAudioPrefs } from './audioDevices';
import { screenShareAudio } from './screenShareAudio';
import { audioMuteStep, pageMicDecision, restartAbortReason } from './deafenGuard';
import { ElementMediaStateDetail, ElementMediaStatePayload, ElementWidgetActions } from './types';
import { isPushToTalkMode } from '../../state/pushToTalk';

export enum CallControlEvent {
  StateUpdate = 'state_update',
}

/** How long a media change waits for Element Call's echo before it counts as done. */
const MEDIA_STATE_ECHO_MS = 1500;

type BackgroundBlur = {
  supported: () => boolean;
  get: () => boolean;
  set: (enabled: boolean) => void;
};

export class CallControl extends EventEmitter implements CallControlState {
  private state: CallControlState;

  private call: ClientWidgetApi;

  private iframe: HTMLIFrameElement;

  private bodyMutationObserver: MutationObserver;

  private controlMutationObserver: MutationObserver;

  private mediaStatePromiseResolver: undefined | (() => void);

  /**
   * A microphone request whose echo has not come yet (cleared by that echo, or after
   * MEDIA_STATE_ECHO_MS). Kept apart from camera requests: a microphone change Element Call
   * reports while only a camera request waits is still yours (Q2).
   */
  private micEchoPending = 0;

  private readonly stopAudioPrefs: () => void;

  private mediaObserver?: MutationObserver;

  private outputTimer?: number;

  /** <video> elements WE muted because the user is deafened (unmuted again on un-deafen). */
  private deafMutedVideos = new WeakSet<HTMLMediaElement>();

  private restarting = false;

  /** Counts the media state requests sent to the call page (a restart aborts on a newer one). */
  private mediaRequests = 0;

  private disposed = false;

  // Whether the microphone was live when the user deafened, so un-deafening can restore it.
  private micWasOnBeforeDeafen = false;

  /** The microphone state Diddy last asked the call page for (deafenGuard.ts, #225). */
  private requestedMicrophone: boolean | undefined;

  /**
   * Your own microphone wish: mute keys, push-to-talk, agent voice, deafen. Diddy's automatic
   * requests (the off and on of a microphone restart, a re-mute while deafened) never change it,
   * so a restart's temporary "off" is not taken as your wish (R1). The confirmed device state is
   * `state.microphone`; the request on its way is `requestedMicrophone`.
   */
  private userMicrophone: boolean | undefined;

  /** Agent voice holds the microphone: no automatic re-enable while it talks to the agent. */
  private agentHold = false;

  /**
   * Whether that request came from Diddy itself (microphone restart, re-mute) rather than from
   * you. Only your own "on" may lift the full mute when its echo arrives (deafenGuard.ts).
   */
  private requestIsAutomatic = false;

  /** Audio elements that re-mute themselves while deafened when the call unmutes them (#225). */
  private guardedAudio = new WeakSet<HTMLMediaElement>();

  /** Media elements whose volume changes get the output volume applied (#142). */
  private watchedVolume = new WeakSet<HTMLMediaElement>();

  private get document(): Document | undefined {
    return this.iframe.contentDocument ?? this.iframe.contentWindow?.document;
  }

  private get screenshareButton(): HTMLElement | undefined {
    const screenshareBtn = this.document?.querySelector(
      '[data-testid="incall_screenshare"]'
    ) as HTMLElement | null;

    return screenshareBtn ?? undefined;
  }

  private get leaveButton(): Element | undefined {
    const leaveBtn = this.document?.querySelector('[data-testid="incall_leave"]');

    return leaveBtn ?? undefined;
  }

  private get settingsButton(): HTMLElement | undefined {
    const settingsButtonLeft = this.document?.querySelector(
      '[data-testid="settings-bottom-left"]'
    ) as HTMLButtonElement | undefined;
    const settingsButtonCenter = this.document?.querySelector(
      '[data-testid="settings-bottom-center"]'
    ) as HTMLButtonElement | undefined;

    return settingsButtonLeft ?? settingsButtonCenter ?? undefined;
  }

  private get reactionsButton(): HTMLElement | undefined {
    const reactionsButton = this.leaveButton?.previousElementSibling as HTMLElement | null;

    return reactionsButton ?? undefined;
  }

  private get spotlightButton(): HTMLInputElement | undefined {
    const spotlightButton = this.document?.querySelector(
      'input[value="spotlight"]'
    ) as HTMLInputElement | null;

    return spotlightButton ?? undefined;
  }

  private get gridButton(): HTMLInputElement | undefined {
    const gridButton = this.document?.querySelector(
      'input[value="grid"]'
    ) as HTMLInputElement | null;

    return gridButton ?? undefined;
  }

  private appliedDeafened = new WeakMap<HTMLMediaElement, boolean>();

  constructor(state: CallControlState, call: ClientWidgetApi, iframe: HTMLIFrameElement) {
    super();

    this.state = state;
    this.call = call;
    this.iframe = iframe;

    this.bodyMutationObserver = new MutationObserver(this.onBodyMutation.bind(this));
    this.controlMutationObserver = new MutationObserver(this.onControlMutation.bind(this));

    // Output device / volume preferences: apply when they change, and when Element Call adds or
    // removes media elements (somebody joins / shares), debounced.
    this.stopAudioPrefs = subscribeAudioPrefs(() => this.scheduleApplyOutput());
  }

  public getState(): CallControlState {
    return this.state;
  }

  public get microphone(): boolean {
    return this.state.microphone;
  }

  /**
   * The microphone state Diddy asked the call page for last, or the reported one when nothing was
   * asked yet. Unlike `microphone` it changes at once, not only with the page's echo.
   */
  public get wantedMicrophone(): boolean {
    return this.userMicrophone ?? this.state.microphone;
  }

  /**
   * Agent voice holds the microphone while you talk to the agent. A microphone restart that is
   * still waiting does not switch it on again meanwhile (R1).
   */
  public holdMicrophone(held: boolean): void {
    this.agentHold = held;
  }

  public get video(): boolean {
    return this.state.video;
  }

  public get sound(): boolean {
    return this.state.sound;
  }

  public get screenshare(): boolean {
    return this.state.screenshare;
  }

  public get spotlight(): boolean {
    return this.state.spotlight;
  }

  public async applyState() {
    const wanted = (): ElementMediaStatePayload => ({
      audio_enabled: this.microphone,
      video_enabled: this.video,
    });
    // At join the call page can be too busy to answer within the widget timeout (10 s, #161). The
    // state is absolute, so sending it once more is safe; it makes sure a muted join stays muted.
    if (!(await this.setMediaState(wanted())) && !this.disposed) {
      await this.setMediaState(wanted());
    }
    this.setSound();
    this.emitStateUpdate();
  }

  public startObserving() {
    if (!this.document) return;

    this.mediaObserver?.disconnect();
    this.mediaObserver = new MutationObserver((records) => this.onMediaMutation(records));
    this.mediaObserver.observe(this.document, { childList: true, subtree: true });
    this.scheduleApplyOutput();

    this.bodyMutationObserver.observe(this.document.body, {
      childList: true,
      subtree: false, // only direct children of body
    });
    this.onBodyMutation();
  }

  private onBodyMutation() {
    if (!this.document) return;

    this.document.body.style.setProperty('background', 'none', 'important');

    const controls = this.leaveButton?.parentElement?.parentElement;
    if (controls) {
      controls.style.setProperty('position', 'absolute');
      controls.style.setProperty('visibility', 'hidden');
    }

    this.observeControls();
  }

  private observeControls() {
    this.controlMutationObserver.disconnect();

    const screenshareBtn = this.screenshareButton;
    if (screenshareBtn) {
      this.controlMutationObserver.observe(screenshareBtn, {
        attributes: true,
        attributeFilter: ['data-kind'],
      });
    }
    const spotlightBtn = this.spotlightButton;
    if (spotlightBtn) {
      this.controlMutationObserver.observe(spotlightBtn, {
        attributes: true,
      });
    }

    this.onControlMutation();
  }

  public applySound() {
    this.setSound();
  }

  /**
   * Asks the call page to switch microphone/camera; resolves with whether the page acknowledged.
   * Never rejects: when the page does not answer (still connecting, or the call just ended) this
   * logs and resolves with `false`. The page's next DeviceMute echo still updates our state.
   * Before, every caller that did not catch (mute keys, deafen, agent voice, the join itself) left
   * "Request timed out" / "Transport stopped" as unhandled rejections in the app log (#161).
   */
  private async setMediaState(
    state: ElementMediaStatePayload,
    automatic = false
  ): Promise<boolean> {
    // Element Call applies only the fields a request names (its DeviceMute handler). Microphone
    // and camera requests therefore name only their own device: a camera click never sends a
    // microphone state again, and a microphone request never resets the camera (Q2).
    if (state.audio_enabled !== undefined) {
      this.requestedMicrophone = state.audio_enabled;
      this.requestIsAutomatic = automatic;
      if (!automatic) this.userMicrophone = state.audio_enabled;
      this.mediaRequests += 1;
      // Element Call echoes only a real change: a request for the state it has waits for nothing
      // (an earlier request's echo may still be on its way and keeps waiting)
      if (state.audio_enabled !== this.state.microphone) {
        const pending = this.mediaRequests;
        this.micEchoPending = pending;
        window.setTimeout(() => {
          if (this.micEchoPending === pending) this.micEchoPending = 0;
        }, MEDIA_STATE_ECHO_MS);
      }
    }
    try {
      await this.call.transport.send(ElementWidgetActions.DeviceMute, state);
    } catch (e) {
      diag(
        `call: mute state audio=${state.audio_enabled} video=${
          state.video_enabled
        } not acknowledged by the call page (${String(e)})`
      );
      return false;
    }
    return new Promise<boolean>((resolve) => {
      if (this.mediaStatePromiseResolver) {
        this.mediaStatePromiseResolver();
      }
      // Element Call only echoes a DeviceMute when the state really changed. Without a camera
      // or permission nothing changes, and the button stayed busy forever (review).
      const timer = window.setTimeout(() => {
        if (this.mediaStatePromiseResolver === done) this.mediaStatePromiseResolver = undefined;
        resolve(true);
      }, MEDIA_STATE_ECHO_MS);
      const done = () => {
        window.clearTimeout(timer);
        resolve(true);
      };
      this.mediaStatePromiseResolver = done;
    });
  }

  private setSound(): void {
    this.applyOutput();
  }

  private scheduleApplyOutput(): void {
    window.clearTimeout(this.outputTimer);
    this.outputTimer = window.setTimeout(() => {
      this.outputTimer = undefined;
      this.applyOutput();
    }, 250);
  }

  /** True when the element plays back the system audio we capture for the screen share. */
  private static carriesLocalShareAudio(el: HTMLMediaElement): boolean {
    const stream = el.srcObject as MediaStream | null;
    if (!stream || typeof stream.getAudioTracks !== 'function') return false;
    return stream.getAudioTracks().some((track) => screenShareAudio.isCurrent(track));
  }

  /**
   * New media elements must not play while you are fully muted. The device and volume work is
   * debounced (250 ms, restarted by every DOM change while tiles are built), so the deafen mute and
   * the guard are applied to added elements here at once.
   */
  private onMediaMutation(records: MutationRecord[]): void {
    if (!this.disposed) {
      const deafened = !this.sound;
      records.forEach((record) => {
        record.addedNodes.forEach((node) => {
          CallControl.mediaElementsIn(node).forEach((el) => {
            this.watchVolume(el);
            if (el.tagName === 'AUDIO') this.guardAudio(el);
            if (deafened) this.applyDeafen(el, true);
          });
        });
      });
    }
    this.scheduleApplyOutput();
  }

  /** The node itself when it is an <audio>/<video>, plus all such elements inside it. */
  private static mediaElementsIn(node: Node): HTMLMediaElement[] {
    if (node.nodeType !== 1) return [];
    const el = node as Element;
    const found: HTMLMediaElement[] = [];
    if (el.tagName === 'AUDIO' || el.tagName === 'VIDEO') found.push(el as HTMLMediaElement);
    if (typeof el.querySelectorAll === 'function') {
      el.querySelectorAll<HTMLMediaElement>('audio, video').forEach((child) => found.push(child));
    }
    return found;
  }

  /** The deafen part of the output state for one element (mute, and the guard for audio). */
  private applyDeafen(el: HTMLMediaElement, deafened: boolean): void {
    const target = el;
    if (target.tagName === 'AUDIO') {
      // Deafened: muted, also when the call unmuted it since (#225). Otherwise only undo our own
      // deafen mute, never the per-user mute of the call (#38).
      const step = audioMuteStep(deafened, this.appliedDeafened.get(target), target.muted);
      this.appliedDeafened.set(target, step.applied);
      if (step.muted !== undefined) target.muted = step.muted;
      this.guardAudio(target);
    } else if (CallControl.carriesLocalShareAudio(target)) {
      // Never replay our own captured system audio locally (would echo / feed back).
      if (!target.muted) target.muted = true;
    } else if (deafened) {
      if (!target.muted) {
        target.muted = true;
        this.deafMutedVideos.add(target);
      }
    } else if (this.deafMutedVideos.has(target)) {
      this.deafMutedVideos.delete(target);
      target.muted = false;
    }
  }

  /** Applies the chosen output device and output volume to the media elements of the call. */
  public applyOutput(): void {
    let callDocument: Document | undefined | null;
    try {
      callDocument = this.iframe.contentDocument ?? this.iframe.contentWindow?.document;
    } catch {
      return;
    }
    const deafened = !this.sound;
    callDocument?.querySelectorAll<HTMLMediaElement>('audio, video').forEach((el) => {
      this.applyDeafen(el, deafened);
      applyAudioOutput(el, deafened);
      this.watchVolume(el);
    });
  }

  /**
   * The call sets a person's level on the element (their volume slider, a returning person). The
   * output volume is applied to it at once, not only at the next layout change (#142).
   */
  private watchVolume(el: HTMLMediaElement): void {
    if (this.watchedVolume.has(el)) return;
    this.watchedVolume.add(el);
    el.addEventListener('volumechange', () => {
      if (this.disposed) return;
      applyAudioOutput(el, !this.sound);
    });
  }

  /**
   * While deafened, an audio element that the call unmutes (it re-attaches tracks when a stream
   * starts) is muted again at once, not only at the next layout change (#225).
   */
  private guardAudio(el: HTMLMediaElement): void {
    if (this.guardedAudio.has(el)) return;
    this.guardedAudio.add(el);
    el.addEventListener('volumechange', () => {
      if (this.disposed || this.sound || el.muted) return;
      diag('call: an audio element was unmuted while fully muted; muting it again');
      this.appliedDeafened.set(el, true);
      // eslint-disable-next-line no-param-reassign
      el.muted = true;
    });
  }

  /**
   * Fallback to make Element Call re-acquire the microphone (used when the live swap in the
   * soundboard mixer is not available): turn the microphone off and on again.
   *
   * The microphone is switched on again only when nothing changed in between: the call is still
   * running, you did not (un)deafen, and nobody asked for another microphone state (mute key,
   * push-to-talk, agent voice). An on-request after a deafen would count as your own unmute and
   * lift the full mute (pageMicDecision in deafenGuard.ts).
   */
  public async restartMicrophone(): Promise<void> {
    if (this.restarting || this.disposed || !this.microphone || !this.sound) return;
    this.restarting = true;
    // The restart's own off and on are automatic: your wish stays what it was (on).
    this.userMicrophone ??= this.microphone;
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, ms);
      });
    const withTimeout = (promise: Promise<unknown>) => Promise.race([promise, wait(2000)]);
    try {
      const off = this.setMediaState({ audio_enabled: false }, true);
      const ticket = this.mediaRequests;
      await withTimeout(off);
      await wait(250);
      const reason = restartAbortReason({
        disposed: this.disposed,
        sound: this.sound,
        held: this.agentHold,
        wanted: this.wantedMicrophone,
        requestsSince: this.mediaRequests - ticket,
      });
      if (reason) {
        diag(`call: microphone restart not finished (${reason})`);
        return;
      }
      // automatic: its echo must never count as your own unmute (it would lift a full mute)
      await withTimeout(this.setMediaState({ audio_enabled: true }, true));
    } finally {
      this.restarting = false;
    }
  }

  public onMediaState(evt: CustomEvent<ElementMediaStateDetail>) {
    const { data } = evt.detail;
    if (!data) return;

    // The page switched the microphone on by itself while you are fully muted (it does when a
    // stream starts, #225): keep the full mute and switch the microphone off again.
    const askedOn = this.requestIsAutomatic ? false : this.requestedMicrophone;
    if (pageMicDecision(!this.sound, data.audio_enabled, askedOn) === 'remute') {
      diag('call: the call page turned the microphone on while fully muted; muting it again');
      if (this.mediaStatePromiseResolver) {
        this.mediaStatePromiseResolver();
        this.mediaStatePromiseResolver = undefined;
      }
      this.setMediaState({ audio_enabled: false }, true);
      return;
    }

    // The echo of Diddy's own microphone request: nothing waits for the microphone any more.
    if (data.audio_enabled === this.requestedMicrophone) this.micEchoPending = 0;
    // You switched the microphone in the call page itself (its "m" key) while no microphone
    // request of Diddy waits and no restart runs (a camera request may): that is your wish now,
    // and what Diddy asks for next starts from it (Q2).
    if (
      typeof data.audio_enabled === 'boolean' &&
      !this.restarting &&
      !this.micEchoPending &&
      data.audio_enabled !== this.requestedMicrophone
    ) {
      this.requestedMicrophone = data.audio_enabled;
      this.userMicrophone = data.audio_enabled;
      this.requestIsAutomatic = false;
    }

    const state = new CallControlState(
      data.audio_enabled ?? this.microphone,
      data.video_enabled ?? this.video,
      this.sound,
      this.screenshare,
      this.spotlight
    );

    this.state = state;
    this.emitStateUpdate();

    if (this.microphone && !this.sound) {
      this.toggleSound(true);
    }

    if (this.mediaStatePromiseResolver) {
      this.mediaStatePromiseResolver();
      this.mediaStatePromiseResolver = undefined;
    }
  }

  private onControlMutation() {
    const screenshare: boolean = this.screenshareButton?.getAttribute('data-kind') === 'primary';
    const spotlight: boolean = this.spotlightButton?.checked ?? false;

    if (screenshare !== this.screenshare) {
      playCallSound(screenshare ? 'streamStarted' : 'streamEnded');
    }
    this.state = new CallControlState(
      this.microphone,
      this.video,
      this.sound,
      screenshare,
      spotlight
    );
    this.emitStateUpdate();
  }

  public toggleMicrophone(silent = false) {
    if (!silent) playCallSound(this.microphone ? 'mute' : 'unmute');
    return this.setMediaState({ audio_enabled: !this.microphone });
  }

  /**
   * The call got its camera but no microphone (the microphone failed while it was set up,
   * soundboard.ts withoutFailedMic). Element Call would still show the microphone as on while
   * nothing is sent: ask for it off, so the call shows it muted and your next unmute opens a new
   * microphone. Automatic: your wish stays (Q3).
   */
  public micUnavailable(): void {
    if (this.disposed) return;
    diag('call: the camera started without its microphone; showing the microphone as muted');
    this.setMediaState({ audio_enabled: false }, true);
  }

  /**
   * Asks for the microphone on or off, silently and as an absolute state, so a request that is
   * still on its way cannot be undone by the next one (push-to-talk, PushToTalkSync.tsx).
   */
  public setMicrophone(enabled: boolean): Promise<boolean> {
    return this.setMediaState({ audio_enabled: enabled });
  }

  public toggleVideo() {
    playCallSound(this.video ? 'cameraOff' : 'cameraOn');
    return this.setMediaState({ video_enabled: !this.video });
  }

  public toggleSound(silent = false) {
    const sound = !this.sound;
    // Callers may pass an event (e.g. as an onClick handler): only a real `true` silences.
    const quiet = silent === true;

    const state = new CallControlState(
      this.microphone,
      this.video,
      sound,
      this.screenshare,
      this.spotlight
    );
    this.state = state;
    this.setSound();
    this.emitStateUpdate();

    if (!sound) {
      // Deafen: remember the microphone you wanted, then mute it, always and absolutely. The
      // reported state can be behind: an "on" still on its way (a microphone restart) would
      // otherwise arrive after the deafen and lift it.
      if (!quiet) playCallSound('deafen');
      this.micWasOnBeforeDeafen = this.wantedMicrophone;
      this.setMicrophone(false);
      return;
    }

    // Un-deafen: bring the microphone back if it was live before. With push-to-talk the key
    // decides (a key still held opens it again), never the state from before the full mute.
    const restoreMic = this.micWasOnBeforeDeafen && !this.wantedMicrophone && !isPushToTalkMode();
    this.micWasOnBeforeDeafen = false;
    if (!quiet) playCallSound('undeafen');
    if (restoreMic) {
      this.setMicrophone(true);
    }
  }

  public toggleScreenshare() {
    const button = this.screenshareButton;
    if (button && !(button as HTMLButtonElement).disabled) {
      // Keep this synchronous: the embedded call needs the original user gesture for capture.
      // Its own controls are hidden, so focus the browsing context rather than that button.
      this.iframe.focus();
      this.iframe.contentWindow?.focus();
    }
    diag(
      `toggleScreenshare: button=${button ? 'found' : 'MISSING'} kind=${
        button?.getAttribute('data-kind') ?? '-'
      } disabled=${(button as HTMLButtonElement | undefined)?.disabled ?? '-'} focus=${
        this.document?.hasFocus() ?? '?'
      }`
    );
    button?.click();
  }

  public toggleSpotlight() {
    if (this.spotlight) {
      this.gridButton?.click();
      return;
    }
    this.spotlightButton?.click();
  }

  public toggleReactions() {
    this.reactionsButton?.click();
  }

  public toggleSettings() {
    this.settingsButton?.click();
  }

  public get backgroundBlur(): BackgroundBlur | undefined {
    const frame = this.iframe.contentWindow as (Window & {
      __diddyBackgroundBlur?: BackgroundBlur;
    }) | null;
    return frame?.__diddyBackgroundBlur;
  }

  public dispose() {
    this.disposed = true;
    playCallSound('disconnect');
    this.bodyMutationObserver.disconnect();
    this.controlMutationObserver.disconnect();
    this.stopAudioPrefs();
    this.mediaObserver?.disconnect();
    window.clearTimeout(this.outputTimer);
  }

  private emitStateUpdate() {
    this.emit(CallControlEvent.StateUpdate);
  }
}

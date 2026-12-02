/**
 * Soundboard. Short audio clips you import yourself; clicking one plays it for everybody in the
 * call and for you.
 *
 * How it reaches the call: we wrap getUserMedia() of the call iframe. The microphone stream is
 * routed through a Web Audio graph (mic -> mixer) and the mixer's output track is handed to Element
 * Call instead of the raw microphone track. Clips are played into the same mixer.
 *
 * Note: if your microphone is muted in the call, the mixed track is muted, so nobody hears clips
 * either (you still hear them locally).
 */
import { useSyncExternalStore } from 'react';
import { deleteBlob, getBlob, putBlob } from '../../utils/blobStore';
import { diag } from '../diagnostics';
import { getCallPrefs, micAutoGain } from '../../state/callPrefs';
import { getAudioPrefs, registerInputGain } from './audioDevices';
import { applyAudioProcessingPolicy } from './audioConstraints';
import { getSharedAudioContext } from './sharedAudio';
import { ClockWatch, discardMicAudioContext, getMicAudioContext, STALL_MS } from './micAudio';
import {
  clearMicProblem,
  reportMicFailure,
  reportMicOpened,
  reportProcessingStopped,
} from './micProblem';
import { createNoiseSuppressor, releaseNoiseSuppressor } from './noiseSuppression';
import { isNativeMic, nativeMicAvailable, openNativeMic, preferredNativeMic } from './nativeMic';
import { PreviewContext, SoundPreview } from './soundPreview';
import { createReopenBudget, MicSwitchGate, MicSwitchTicket, recoverEndedMic } from './micSwitch';
import { hotkeyToString, normalizeHotkeyMap, SoundHotkey } from './soundboardHotkeys';

export type Clip = {
  id: string;
  name: string;
  /** Where the clip came from on MyInstants (/media/sounds/…): such clips sync to your devices (#248). */
  myinstants?: string;
};

/** A change you made to a MyInstants clip; the sync writes it to your account (#248). */
export type SoundboardUserChange =
  | { kind: 'added'; path: string; name: string }
  | { kind: 'removed'; path: string };

const CLIPS_KEY = 'soundboardClips';
const VOLUME_KEY = 'soundboardVolume';
/** Clip id -> keyboard shortcut ("Ctrl+Alt+Digit1"), on this device only like the clips. */
const HOTKEYS_KEY = 'soundboardHotkeys';
/** Desktop app: shortcuts also work while Diddy is in the background (during a call). */
const HOTKEYS_GLOBAL_KEY = 'soundboardHotkeysGlobal';
const MAX_SECONDS = 20;

const blobKey = (id: string) => `clip:${id}`;

/** How often the clock of the mix context is checked, and after how many stops it is given up. */
const CLOCK_CHECK_MS = 1000;

/**
 * The input ended while the mix was built: the microphone is opened again before the mixed track
 * is handed out, but not longer than this. A pending getUserMedia() must not leave the call with a
 * live mixed track over an ended input (R5).
 */
export const SETUP_RECOVERY_WAIT_MS = 4000;

/**
 * The mix could not get a working microphone while it was set up. Thrown by `mixInto` and passed
 * on by getUserMedia (never swapped for the plain, ended microphone): the call opens the
 * microphone again.
 */
export class MicSetupError extends Error {
  public readonly name = 'NotReadableError';
}
const MAX_MIXER_STALLS = 2;

/** Keep every microphone entry point on the current voice-processing policy. */
const forceProcessingOff = (c?: MediaTrackConstraints): MediaTrackConstraints =>
  applyAudioProcessingPolicy(c ?? {}, getCallPrefs().echoCancellation, micAutoGain());

/** Audio constraints with the echo preference and (optionally) the chosen microphone merged in. */
const mergeAudioConstraints = (
  audio: true | MediaTrackConstraints,
  deviceId?: string
): true | MediaTrackConstraints => {
  const echoOff = !getCallPrefs().echoCancellation;
  if (!echoOff && !deviceId) return audio;
  return {
    ...forceProcessingOff(audio === true ? {} : audio),
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
};

/** The same constraints without any device choice (system default microphone). */
const withoutDevice = (audio: true | MediaTrackConstraints): true | MediaTrackConstraints => {
  if (audio === true) return audio;
  const { deviceId, ...rest } = audio;
  return rest;
};

/** Record the successful request and reported settings, without logging full device ids. */
const logMicSettings = (
  context: string,
  audio: true | MediaTrackConstraints | undefined,
  settings: MediaTrackSettings & { voiceIsolation?: boolean }
): void => {
  const shortIds = (ids: string | string[] | undefined) =>
    typeof ids === 'string' ? ids.slice(0, 8) : ids?.map((id) => id.slice(0, 8));
  const asked = JSON.stringify(audio, (key, value) => {
    if (key !== 'deviceId' || !value) return value;
    return typeof value === 'string' || Array.isArray(value)
      ? shortIds(value)
      : { exact: shortIds(value.exact), ideal: shortIds(value.ideal) };
  });
  diag(
    `${context} asked=${asked} got=${JSON.stringify({
      // null means the browser did not report the setting, not that processing is off.
      echoCancellation: settings.echoCancellation ?? null,
      noiseSuppression: settings.noiseSuppression ?? null,
      autoGainControl: settings.autoGainControl ?? null,
      voiceIsolation: settings.voiceIsolation ?? null,
      sampleRate: settings.sampleRate,
      deviceId: settings.deviceId?.slice(0, 8),
    })}`
  );
};

type MicMix = {
  /** The context the mix runs in (micAudio.ts); clips for the call are played in it. */
  ctx: AudioContext;
  /** Clips are connected here to be heard by the call. */
  bus: GainNode;
  /** Ends the mixed track as if the microphone was unplugged: LiveKit opens a new one. */
  fail: () => void;
  stop: () => void;
  /** Swaps the microphone under the mixer (live switching of the input device). */
  replaceMic: (track: MediaStreamTrack) => void;
  /** The microphone track currently under the mixer. */
  getMic: () => MediaStreamTrack;
};

type Snapshot = {
  clips: Clip[];
  volume: number;
  /** True while a call microphone is routed through the soundboard. */
  inCall: boolean;
  playing: string | undefined;
  /** clip id -> canonical shortcut string (see soundboardHotkeys.ts) */
  hotkeys: Record<string, string>;
  hotkeysGlobal: boolean;
};

const readJson = (key: string): unknown => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
};

const store = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable: the choice lasts until the app is closed
  }
};

class Soundboard {
  private listeners = new Set<() => void>();

  private clips: Clip[];

  private volume: number;

  /** The audio constraints the microphone of the current mix was opened with. */
  private micConstraints?: true | MediaTrackConstraints;

  private mixes = new Set<MicMix>();

  /** Binds a live microphone switch to the mixes (the call) it started for. */
  private micSwitches = new MicSwitchGate<MicMix>();

  /** How long a mix being set up waits for its ended input to come back (SETUP_RECOVERY_WAIT_MS). */
  public setupRecoveryWaitMs = SETUP_RECOVERY_WAIT_MS;

  /** The switch the recovery of an ended microphone runs per mix (isRecoveryTakenOver). */
  private recoveryTickets = new WeakMap<MicMix, MicSwitchTicket<MicMix>>();

  /** Opens a new microphone under a mix whose microphone ended (set by installSoundboard). */
  private micReopener?: (mix: MicMix) => Promise<boolean>;

  private buffers = new Map<string, AudioBuffer>();

  private playing?: string;

  /** Clips that are playing right now. */
  private active = new Set<AudioBufferSourceNode>();

  /** The same clips, played into call mixes that run in a context of their own (micAudio.ts). */
  private callSources = new Set<AudioBufferSourceNode>();

  /** Watches the clock of the mix context while a mix runs (see checkClock). */
  private clockWatch = new ClockWatch();

  private clockTimer?: ReturnType<typeof setInterval>;

  /** How often the mix context stopped in this session. */
  private stalls = 0;

  /** After repeated stalls the call gets the plain microphone for the rest of the session. */
  private bypassMixer = false;

  private hotkeys: Record<string, string>;

  private hotkeysGlobal: boolean;

  private snapshot: Snapshot;

  private userChangeListener?: (change: SoundboardUserChange) => void;

  /** The account sync listens here; changes the sync itself makes are not reported. */
  public onUserChange(listener: ((change: SoundboardUserChange) => void) | undefined) {
    this.userChangeListener = listener;
  }

  constructor() {
    try {
      this.clips = JSON.parse(localStorage.getItem(CLIPS_KEY) ?? '[]') as Clip[];
    } catch {
      this.clips = [];
    }
    const v = Number(localStorage.getItem(VOLUME_KEY));
    this.volume = Number.isFinite(v) && v > 0 ? Math.min(1, v) : 0.8;
    this.hotkeys = normalizeHotkeyMap(
      readJson(HOTKEYS_KEY),
      this.clips.map((c) => c.id)
    );
    this.hotkeysGlobal = readJson(HOTKEYS_GLOBAL_KEY) === true;
    this.snapshot = this.buildSnapshot();
  }

  private buildSnapshot(): Snapshot {
    return {
      clips: this.clips,
      volume: this.volume,
      inCall: this.mixes.size > 0,
      playing: this.playing,
      hotkeys: this.hotkeys,
      hotkeysGlobal: this.hotkeysGlobal,
    };
  }

  private emit() {
    this.snapshot = this.buildSnapshot();
    this.listeners.forEach((l) => l());
  }

  public subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = () => this.snapshot;

  /** The app-wide shared context (never closed). */
  private getContext(): AudioContext {
    return getSharedAudioContext();
  }

  public setVolume(volume: number) {
    this.volume = volume;
    localStorage.setItem(VOLUME_KEY, String(volume));
    this.emit();
  }

  /** Assigns a keyboard shortcut to a clip (undefined removes it). */
  public setHotkey(id: string, hotkey: SoundHotkey | undefined) {
    const next = { ...this.hotkeys };
    if (hotkey) next[id] = hotkeyToString(hotkey);
    else delete next[id];
    this.hotkeys = next;
    store(HOTKEYS_KEY, JSON.stringify(next));
    this.emit();
  }

  public setHotkeysGlobal(global: boolean) {
    this.hotkeysGlobal = global;
    store(HOTKEYS_GLOBAL_KEY, JSON.stringify(global));
    this.emit();
  }

  public async addClip(file: File, myinstants?: string): Promise<void> {
    if (!file.type.startsWith('audio/') && !/\.(mp3|wav|ogg|m4a|aac|flac|webm)$/i.test(file.name)) {
      throw new Error('Choose an audio file (mp3, wav, ogg, m4a …).');
    }
    const data = await file.arrayBuffer();
    // decodeAudioData consumes its buffer, give it a copy so the original can still be stored
    const buffer = await this.getContext().decodeAudioData(data.slice(0));
    if (buffer.duration > MAX_SECONDS) {
      throw new Error(`Clips can be at most ${MAX_SECONDS} seconds long.`);
    }
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await putBlob(blobKey(id), file);
    this.buffers.set(id, buffer);
    const clip: Clip = { id, name: file.name.replace(/\.[^.]+$/, '').slice(0, 40) };
    if (myinstants) clip.myinstants = myinstants;
    this.clips = [...this.clips, clip];
    localStorage.setItem(CLIPS_KEY, JSON.stringify(this.clips));
    this.emit();
  }

  /** Remembers where an older clip came from on MyInstants (it then syncs too). */
  public setClipSource(id: string, myinstants: string) {
    if (!this.clips.some((c) => c.id === id && !c.myinstants)) return;
    this.clips = this.clips.map((c) => (c.id === id ? { ...c, myinstants } : c));
    localStorage.setItem(CLIPS_KEY, JSON.stringify(this.clips));
    this.emit();
  }

  public hasClipNamed(name: string): boolean {
    const wanted = name.slice(0, 40).toLowerCase();
    return this.clips.some((c) => c.name.toLowerCase() === wanted);
  }

  /**
   * Adds a clip from downloaded bytes, e.g. from MyInstants. Resolves false if it already exists.
   * `myinstants` is its MyInstants path; `fromSync` marks a download the account sync started.
   */
  public async addClipFromBytes(
    name: string,
    bytes: ArrayBuffer,
    type = 'audio/mpeg',
    myinstants?: string,
    fromSync = false
  ): Promise<boolean> {
    const title = name.slice(0, 40);
    if (myinstants && this.clips.some((c) => c.myinstants === myinstants)) return false;
    if (this.hasClipNamed(title)) {
      // Imported before the sync existed: from now on it is known as this MyInstants sound.
      const existing = this.clips.find((c) => c.name.toLowerCase() === title.toLowerCase());
      if (myinstants && existing && !existing.myinstants) {
        this.setClipSource(existing.id, myinstants);
        if (!fromSync) this.userChangeListener?.({ kind: 'added', path: myinstants, name: title });
      }
      return false;
    }
    await this.addClip(new File([bytes], `${title}.mp3`, { type }), myinstants);
    if (myinstants && !fromSync) {
      this.userChangeListener?.({ kind: 'added', path: myinstants, name: title });
    }
    return true;
  }

  /** Previews of sounds not imported yet, for you only; one at a time (#205). */
  public readonly previews = new SoundPreview(() => this.getContext() as unknown as PreviewContext);

  /** Plays (or, for the sound already previewing, stops) audio for you only before importing. */
  public previewToggle(key: string, load: () => Promise<ArrayBuffer>): Promise<void> {
    return this.previews.toggle(key, load, this.volume);
  }

  public stopPreview() {
    this.previews.stop();
  }

  public async removeClip(id: string, fromSync = false): Promise<void> {
    const removed = this.clips.find((c) => c.id === id);
    await deleteBlob(blobKey(id));
    this.buffers.delete(id);
    this.clips = this.clips.filter((c) => c.id !== id);
    localStorage.setItem(CLIPS_KEY, JSON.stringify(this.clips));
    if (this.hotkeys[id] !== undefined) {
      const rest = { ...this.hotkeys };
      delete rest[id];
      this.hotkeys = rest;
      store(HOTKEYS_KEY, JSON.stringify(rest));
    }
    if (removed?.myinstants && !fromSync) {
      this.userChangeListener?.({ kind: 'removed', path: removed.myinstants });
    }
    this.emit();
  }

  private async loadBuffer(id: string): Promise<AudioBuffer | undefined> {
    const cached = this.buffers.get(id);
    if (cached) return cached;
    const blob = await getBlob(blobKey(id));
    if (!blob) return undefined;
    const buffer = await this.getContext().decodeAudioData(await blob.arrayBuffer());
    this.buffers.set(id, buffer);
    return buffer;
  }

  /** Plays a clip locally and, while in a call, into the call. */
  public async play(id: string): Promise<void> {
    const buffer = await this.loadBuffer(id);
    if (!buffer) return;
    const ctx = this.getContext();

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = this.volume;
    source.connect(gain);
    gain.connect(ctx.destination);
    this.mixes.forEach((mix) => {
      if (mix.ctx === ctx) gain.connect(mix.bus);
      else this.playIntoMix(mix, buffer);
    });

    this.active.add(source);
    this.playing = id;
    this.emit();
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      this.active.delete(source);
      if (this.active.size === 0 && this.playing !== undefined) {
        this.playing = undefined;
        this.emit();
      }
    };
    source.start();
  }

  /** Plays a clip into a call mix whose context is not the local one (nodes cannot cross). */
  private playIntoMix(mix: MicMix, buffer: AudioBuffer): void {
    try {
      const source = mix.ctx.createBufferSource();
      source.buffer = buffer;
      const gain = mix.ctx.createGain();
      gain.gain.value = this.volume;
      source.connect(gain);
      gain.connect(mix.bus);
      this.callSources.add(source);
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
        this.callSources.delete(source);
      };
      source.start();
    } catch (e) {
      diag(`soundboard: clip into the call failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * The mix context must keep running: if its clock stands still, the call hears silence while
   * everything looks fine. Then the mixed track is ended like an unplugged microphone, LiveKit
   * opens the microphone again and gets a fresh mix in a fresh context. Stopping a second time
   * means the processing cannot work here: the plain microphone is used from then on.
   */
  private checkClock(): void {
    const [first] = Array.from(this.mixes);
    if (!first) {
      this.stopClockWatch();
      return;
    }
    const { ctx } = first;
    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      ctx.resume().catch(() => undefined);
    }
    if (!this.clockWatch.update(performance.now(), ctx.currentTime, ctx.state)) return;
    this.stalls += 1;
    diag(
      `mic mixer stalled: audio clock stood still for ${STALL_MS} ms (state=${ctx.state} rate=${ctx.sampleRate}), stall ${this.stalls}`
    );
    if (this.stalls >= MAX_MIXER_STALLS) {
      this.bypassMixer = true;
      diag('mic mixer off for this session: the call gets the plain microphone');
      reportProcessingStopped();
    }
    this.clockWatch.reset();
    Array.from(this.mixes).forEach((mix) => mix.fail());
    discardMicAudioContext(ctx);
  }

  private startClockWatch(): void {
    if (this.clockTimer !== undefined) return;
    this.clockWatch.reset();
    this.clockTimer = setInterval(() => this.checkClock(), CLOCK_CHECK_MS);
  }

  private stopClockWatch(): void {
    if (this.clockTimer === undefined) return;
    clearInterval(this.clockTimer);
    this.clockTimer = undefined;
  }

  /**
   * What a click on a clip (or its shortcut) does: stops it while it is the clip playing,
   * otherwise plays it.
   */
  public toggle(id: string): Promise<void> {
    if (this.playing === id) {
      this.stopAll();
      return Promise.resolve();
    }
    return this.play(id);
  }

  private recordingHotkey = false;

  /** True while the menu records a shortcut: the pressed key must not play a clip meanwhile. */
  public isRecordingHotkey(): boolean {
    return this.recordingHotkey;
  }

  public setRecordingHotkey(recording: boolean): void {
    this.recordingHotkey = recording;
  }

  public hasClip(id: string): boolean {
    return this.clips.some((c) => c.id === id);
  }

  /** Stops every clip that is playing right now, for you and for the call. */
  public stopAll(): void {
    // onended runs for each source and cleans up its gain node and the state.
    [...Array.from(this.active), ...Array.from(this.callSources)].forEach((source) => {
      try {
        source.stop();
      } catch {
        // already stopped
      }
    });
  }

  /** True while a call microphone runs through the mixer (so it can be swapped live). */
  public hasMix(): boolean {
    return this.mixes.size > 0;
  }

  /**
   * Starts a live microphone switch bound to the mixes running now, or only to `only`
   * (micSwitch.ts). A switch that is still running is superseded.
   */
  public beginMicSwitch(only?: MicMix): MicSwitchTicket<MicMix> {
    const ticket = this.micSwitches.begin(
      only ? [only].filter((m) => this.mixes.has(m)) : this.mixes
    );
    if (only) this.recoveryTickets.set(only, ticket);
    return ticket;
  }

  /**
   * True when a switch newer than the recovery running for `mix` started for it (micSwitch.ts):
   * the newer switch decides about the mix, the old recovery must not end it (R4).
   */
  public isRecoveryTakenOver(mix: MicMix): boolean {
    return this.micSwitches.takenOver(this.recoveryTickets.get(mix), mix);
  }

  /** A new recovery for `mix` starts: forget the ticket of an earlier one. */
  public forgetRecovery(mix: MicMix): void {
    this.recoveryTickets.delete(mix);
  }

  /** True when the microphone under the switch's mix has ended (unplugged, capture ended). */
  public isMicEnded(ticket: MicSwitchTicket<MicMix>): boolean {
    const [mix] = this.micSwitches.targets(ticket, this.mixes);
    return mix?.getMic().readyState === 'ended';
  }

  /**
   * Ends the mixes of this switch whose microphone ended, so the call re-acquires its microphone
   * (micSwitch.ts). Only while the switch is still the newest one: a newer switch decides about
   * the mixes, and ending them now would make it drop its new microphone (Q4).
   */
  public failEndedMixes(ticket: MicSwitchTicket<MicMix> | undefined): void {
    if (!ticket) return;
    this.micSwitches
      .targets(ticket, this.mixes)
      .filter((mix) => mix.getMic().readyState === 'ended')
      .forEach((mix) => mix.fail());
  }

  /** Sets how a mix gets a new microphone when its own one ends (see installSoundboard). */
  public setMicReopener(reopen: (mix: MicMix) => Promise<boolean>): void {
    this.micReopener = reopen;
  }

  /** False once a newer switch started or the mixes of the switch's call are gone. */
  public isMicSwitchCurrent(ticket: MicSwitchTicket<MicMix>): boolean {
    return this.micSwitches.targets(ticket, this.mixes).length > 0;
  }

  /**
   * Swaps the microphone of the mixes the switch started with. Returns false when none of them
   * runs anymore or a newer switch started; the caller then stops the track.
   */
  public replaceMic(track: MediaStreamTrack, ticket: MicSwitchTicket<MicMix>): boolean {
    const targets = this.micSwitches.targets(ticket, this.mixes);
    if (targets.length === 0) return false;
    targets.forEach((mix, i) => mix.replaceMic(i === 0 ? track : track.clone()));
    return true;
  }

  /** True when the microphone under the switch's mix is the native one (voice processing off). */
  public isNativeMicInMix(ticket: MicSwitchTicket<MicMix>): boolean {
    const [mix] = this.micSwitches.targets(ticket, this.mixes);
    return isNativeMic(mix?.getMic());
  }

  /** deviceId of the microphone under the switch's first mix, if any. */
  public getMicDeviceId(ticket: MicSwitchTicket<MicMix>): string | undefined {
    const [mix] = this.micSwitches.targets(ticket, this.mixes);
    return mix?.getMic().getSettings?.().deviceId;
  }

  /** The audio constraints the microphone of the current mix was opened with. */
  public getMicConstraints(): true | MediaTrackConstraints | undefined {
    return this.micConstraints;
  }

  /** Remembers the constraints a replacement microphone was opened with. */
  public setMicConstraints(constraints: true | MediaTrackConstraints): void {
    this.micConstraints = constraints;
  }

  /**
   * Tries to switch the running microphone to `deviceId` without re-opening it. Only possible with
   * a single mix. Resolves true when the track really reports the new device afterwards.
   */
  public async applyMicDevice(deviceId: string, ticket: MicSwitchTicket<MicMix>): Promise<boolean> {
    const targets = this.micSwitches.targets(ticket, this.mixes);
    if (this.mixes.size !== 1 || targets.length !== 1) return false;
    const [mix] = targets;
    const track = mix.getMic();
    const audio = forceProcessingOff({ deviceId: { exact: deviceId } });
    try {
      await track.applyConstraints(audio);
    } catch {
      return false;
    }
    const settings = track.getSettings?.() ?? {};
    const matched = settings.deviceId === deviceId;
    logMicSettings(
      `live microphone switch via applyConstraints matched=${matched}`,
      audio,
      settings
    );
    return matched;
  }

  /**
   * Wraps a microphone stream so clips can be mixed into it. Returns a stream with the mixed audio
   * track (behaving like the microphone track) and the original video tracks.
   */
  public async mixInto(
    stream: MediaStream,
    audioConstraints?: true | MediaTrackConstraints
  ): Promise<MediaStream> {
    const [mic] = stream.getAudioTracks();
    if (!mic) return stream;
    if (this.bypassMixer) return stream;
    // Without clips, a custom input volume or a chosen microphone there is nothing to process, so
    // keep the plain microphone: the most direct, glitch-free path to the call. (A chosen
    // microphone goes through the mixer so it can be switched live without Element Call's help.)
    const audioPrefs = getAudioPrefs();
    const wantNoiseSuppression = getCallPrefs().noiseSuppression;
    if (
      this.clips.length === 0 &&
      audioPrefs.inputVolume === 1 &&
      audioPrefs.input === '' &&
      !wantNoiseSuppression
    ) {
      return stream;
    }

    // The input can end while the mix is still being built (the native microphone on a default
    // input change while RNNoise loads): watch it from here on, not only once the mix runs.
    let endedWhileBuilding = mic.readyState === 'ended';
    const onEndedWhileBuilding = () => {
      endedWhileBuilding = true;
    };
    mic.addEventListener('ended', onEndedWhileBuilding);

    // A context of its own without output device where possible (micAudio.ts).
    const ctx = getMicAudioContext();
    // A suspended context would make the microphone silent. Better no soundboard than no voice.
    if (ctx.state !== 'running') {
      await Promise.race([ctx.resume(), new Promise((resolve) => setTimeout(resolve, 800))]).catch(
        () => {}
      );
      // the state may have changed while waiting (TypeScript narrowed it to the first check)
      if ((ctx.state as AudioContextState) !== 'running') {
        mic.removeEventListener('ended', onEndedWhileBuilding);
        return stream;
      }
    }
    let currentMic = mic;
    let source = ctx.createMediaStreamSource(new MediaStream([mic]));
    const destination = ctx.createMediaStreamDestination();
    const bus = ctx.createGain();
    // Input volume preference (live)
    const micGain = ctx.createGain();
    const unregisterGain = registerInputGain(micGain);
    // Noise suppression sits between the microphone and the volume (not on the soundboard bus)
    const suppressor = wantNoiseSuppression ? await createNoiseSuppressor(ctx) : undefined;
    const micEntry: AudioNode = suppressor ?? micGain;
    if (suppressor) suppressor.connect(micGain);
    source.connect(micEntry);
    micGain.connect(destination);
    bus.connect(destination);

    const [mixed] = destination.stream.getAudioTracks();
    const nativeStop = mixed.stop.bind(mixed);

    // Unplugged / revoked microphone, or the native capture ended. The mixed track would stay live
    // and silent (LiveKit re-acquires only an ended track, and does not even try while muted):
    // open a new microphone under the mix, else end the mixed track for real (micSwitch.ts).
    const reopenBudget = createReopenBudget();
    const onMicEnded = (evt?: Event): Promise<unknown> | undefined => {
      const ended = (evt?.target as MediaStreamTrack | null) ?? currentMic;
      ended.removeEventListener('ended', onMicEnded);
      if (stopped || ended !== currentMic) return undefined;
      diag(`mic mixer: the microphone ended (${currentMic.label || 'unknown'}); opening it again`);
      const reopen = this.micReopener;
      this.forgetRecovery(mix);
      // Settled once anything else put a microphone under the mix (a switch from the device menu)
      // or the mix ended: then an old recovery must not end the working replacement. Also while a
      // newer switch for this mix still runs: it decides (puts its microphone in, or ends the mix
      // itself when it fails); ending the mix now would make it drop its new microphone (R4).
      const settled = () => stopped || currentMic !== ended || this.isRecoveryTakenOver(mix);
      const failUnlessSettled = () => {
        if (!settled()) mix.fail();
      };
      return recoverEndedMic(
        {
          reopen: () => (reopen ? reopen(mix) : Promise.resolve(false)),
          fail: failUnlessSettled,
          settled,
          log: diag,
        },
        reopenBudget
      ).catch(failUnlessSettled);
    };

    let stopped = false;
    const mix: MicMix = {
      ctx,
      bus,
      getMic: () => currentMic,
      stop: () => {
        if (stopped) return;
        stopped = true;
        currentMic.removeEventListener('ended', onMicEnded);
        unregisterGain();
        source.disconnect();
        releaseNoiseSuppressor(suppressor);
        micGain.disconnect();
        bus.disconnect();
        this.mixes.delete(mix);
        if (this.mixes.size === 0) {
          this.micConstraints = undefined;
          this.stopClockWatch();
        }
        this.emit();
      },
      fail: () => {
        if (stopped) return;
        mixed.stop();
        mixed.dispatchEvent(new Event('ended'));
      },
      replaceMic: (track) => {
        const old = currentMic;
        old.removeEventListener('ended', onMicEnded);
        source.disconnect();
        currentMic = track;
        source = ctx.createMediaStreamSource(new MediaStream([track]));
        source.connect(micEntry);
        track.addEventListener('ended', onMicEnded);
        old.stop();
      },
    };
    this.mixes.add(mix);
    this.micConstraints = audioConstraints ?? true;
    this.startClockWatch();
    this.emit();
    diag(
      `mic mixer on rate=${ctx.sampleRate} noiseSuppression=${suppressor ? 'on' : 'off'} clips=${
        this.clips.length
      }`
    );

    // Behave like the microphone track for code that inspects or reconfigures it.
    Object.defineProperties(mixed, {
      label: { get: () => currentMic.label },
      getSettings: { value: () => currentMic.getSettings() },
      getConstraints: { value: () => currentMic.getConstraints() },
      getCapabilities: { value: () => currentMic.getCapabilities?.() ?? {} },
      // Keep the voice-processing preference when somebody reconfigures the microphone.
      applyConstraints: {
        value: (c?: MediaTrackConstraints) =>
          currentMic.applyConstraints(getCallPrefs().echoCancellation ? c : forceProcessingOff(c)),
      },
    });
    mixed.stop = () => {
      nativeStop();
      currentMic.stop();
      mix.stop();
    };
    mic.addEventListener('ended', onMicEnded);
    mic.removeEventListener('ended', onEndedWhileBuilding);
    // Ended while the mix was built: never hand out a live track over a dead input. Wait for the
    // reopen (bounded); a reopen that hangs fails the start, so the call opens the microphone
    // again instead of publishing a live, silent track (R5).
    if (endedWhileBuilding || mic.readyState === 'ended') {
      const recovery = onMicEnded();
      let finished = true;
      if (recovery) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        finished = await Promise.race([
          recovery.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), this.setupRecoveryWaitMs);
          }),
        ]);
        clearTimeout(timer);
      }
      // The reopen may also have failed before the wait was over: then the mixed track ended
      // already, and its "ended" fired before anybody listened. Hand out only a live mix over a
      // live input, else fail the start so the call opens the microphone again (Q5).
      const live = !stopped && currentMic.readyState !== 'ended' && mixed.readyState !== 'ended';
      if (!finished || !live) {
        diag(
          `mic mixer: the microphone ended during setup and ${
            finished ? 'could not be opened again' : 'did not come back in time'
          }`
        );
        if (!stopped) mixed.stop();
        throw new MicSetupError('the microphone ended while the call mixer was set up');
      }
    }

    const result = new MediaStream([mixed]);
    stream.getVideoTracks().forEach((track) => result.addTrack(track));
    return result;
  }
}

export const soundboard = new Soundboard();

/**
 * The microphone of a getUserMedia() answer failed while its mix was set up (MicSetupError). The
 * camera opened with it must not depend on that: its live video tracks go to the call alone.
 * LiveKit publishes only what a combined request returned, and Element Call starts no capture of
 * its own for the missing microphone, so `micLost` is told (setTimeout, after the hand-over): the
 * call then shows the microphone as muted, honestly, and your next unmute opens it again (Q3).
 * Without video the start fails. Every track that is not handed over is stopped.
 */
export const withoutFailedMic = (
  stream: MediaStream,
  error: MicSetupError,
  micLost?: () => void
): MediaStream => {
  stream.getAudioTracks().forEach((track) => track.stop());
  const video = stream.getVideoTracks().filter((track) => track.readyState !== 'ended');
  if (video.length === 0) {
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }
  diag('getUserMedia: the microphone failed during setup; handing over the camera alone');
  if (micLost) setTimeout(micLost, 0);
  return new MediaStream(video);
};

/** The preferred microphone, but only while that device is still plugged in. */
const getPreferredInputId = async (devices: MediaDevices): Promise<string | undefined> => {
  const { input } = getAudioPrefs();
  if (!input) return undefined;
  try {
    const list = await devices.enumerateDevices();
    return list.some((d) => d.kind === 'audioinput' && d.deviceId === input) ? input : undefined;
  } catch {
    return undefined;
  }
};

let liveSwitch: (() => Promise<boolean>) | undefined;

/**
 * Re-opens the microphone with the current input preference and swaps it into the running call
 * without Element Call noticing. Returns false when that is not possible (no call microphone runs
 * through the soundboard mixer), in which case the caller has to restart capture differently.
 */
export const switchLiveMicrophone = async (): Promise<boolean> => {
  if (!liveSwitch) return false;
  try {
    return await liveSwitch();
  } catch (e) {
    diag(`live microphone switch failed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
};

/**
 * Wraps getUserMedia() of the call iframe. Safe to call repeatedly. `micLost`: a combined
 * camera and microphone start got the camera only (withoutFailedMic).
 */
export const installSoundboard = (win: Window | null | undefined, micLost?: () => void) => {
  const devices = win?.navigator?.mediaDevices as
    | (MediaDevices & { __cinnySoundboard?: boolean })
    | undefined;
  if (!devices || typeof devices.getUserMedia !== 'function' || devices.__cinnySoundboard) return;

  const original = devices.getUserMedia.bind(devices);
  /**
   * Opens the preferred microphone (else the default) and swaps it under the running mixes, or
   * under `endedMix` only when its microphone ended. Bound to the call running now: when it ends
   * (or a newer switch starts) while we wait for a device, the new microphone is dropped instead
   * of replacing another call's microphone.
   */
  const switchMic = async (
    endedMix?: MicMix,
    started?: (ticket: MicSwitchTicket<MicMix>) => void
  ): Promise<boolean> => {
    if (!soundboard.hasMix()) return false;
    const ticket = soundboard.beginMicSwitch(endedMix);
    started?.(ticket);
    // a dead microphone cannot be reconfigured and is never "already the wanted one"
    const reopen = endedMix !== undefined || soundboard.isMicEnded(ticket);
    const what = endedMix ? 'reopening the ended microphone' : 'live microphone switch';
    const superseded = (track?: MediaStreamTrack): boolean => {
      if (soundboard.isMicSwitchCurrent(ticket)) return false;
      track?.stop();
      diag(`${what} dropped: its call ended or a newer switch started`);
      return true;
    };
    /** A track that ended before it reached the mix would leave the mix silent. */
    const usable = (track: MediaStreamTrack): boolean => {
      if (track.readyState !== 'ended') return true;
      diag(`${what}: the new microphone ended at once`);
      return false;
    };
    const deviceId = await getPreferredInputId(devices);
    // The call that asked is gone: a new call opens the preferred microphone by itself.
    if (superseded()) return true;
    // Already on the wanted microphone: nothing to do (re-opening would glitch other apps' audio).
    if (!reopen && deviceId !== undefined && soundboard.getMicDeviceId(ticket) === deviceId) {
      return true;
    }
    const base = soundboard.getMicConstraints() ?? true;
    const audio = mergeAudioConstraints(deviceId ? base : withoutDevice(base), deviceId);
    // Native microphone: open the new device natively too, never via WebKit (that would bring
    // back voice processing and its ducking of other apps).
    if (soundboard.isNativeMicInMix(ticket) && !getCallPrefs().echoCancellation) {
      const track = await openNativeMic(await preferredNativeMic(devices, deviceId));
      if (superseded(track)) return true;
      if (!usable(track) || !soundboard.replaceMic(track, ticket)) {
        track.stop();
        return false;
      }
      soundboard.setMicConstraints(audio);
      diag(`${what} via native capture device=${track.label}`);
      return true;
    }
    // Cheapest first: ask the running track to change device.
    if (!reopen && deviceId !== undefined && (await soundboard.applyMicDevice(deviceId, ticket))) {
      if (!superseded()) soundboard.setMicConstraints(audio);
      return true;
    }
    if (superseded()) return true;
    let used = audio;
    let raw: MediaStream;
    try {
      raw = await original({ audio, video: false });
    } catch (e) {
      // The preferred microphone is gone or refused: an ended microphone comes back on the default.
      if (!reopen || deviceId === undefined) throw e;
      diag(`${what}: preferred microphone failed, using default: ${String(e)}`);
      used = mergeAudioConstraints(withoutDevice(base));
      raw = await original({ audio: used, video: false });
    }
    const [track] = raw.getAudioTracks();
    if (!track) return false;
    if (superseded(track)) return true;
    if (!usable(track) || !soundboard.replaceMic(track, ticket)) {
      track.stop();
      return false;
    }
    soundboard.setMicConstraints(used);
    logMicSettings(`${what} via getUserMedia`, used, track.getSettings?.() ?? {});
    return true;
  };
  liveSwitch = async () => {
    // bound to this switch's ticket: an older switch that fails never ends what a newer one runs
    let ticket: MicSwitchTicket<MicMix> | undefined;
    // A newer switch (or the end of the call) took over: it decides, so this failure is handled
    // and the device picker must not restart the microphone over it (Q4).
    const superseded = (): boolean => {
      if (!ticket || soundboard.isMicSwitchCurrent(ticket)) return false;
      diag('live microphone switch failed late; a newer switch took over');
      return true;
    };
    try {
      if (
        await switchMic(undefined, (t) => {
          ticket = t;
        })
      )
        return true;
    } catch (e) {
      if (superseded()) return true;
      soundboard.failEndedMixes(ticket);
      throw e;
    }
    if (superseded()) return true;
    // a switch that found the microphone already ended must not leave a silent mix behind
    soundboard.failEndedMixes(ticket);
    return false;
  };
  soundboard.setMicReopener((mix) => switchMic(mix));
  devices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
    const wants = `${constraints?.audio ? 'audio ' : ''}${
      constraints?.video ? 'video' : ''
    }`.trim();
    let effective = constraints;
    let withDevice = false;
    let usedAudio: true | MediaTrackConstraints | undefined;
    if (constraints?.audio) {
      const deviceId = await getPreferredInputId(devices);
      withDevice = deviceId !== undefined;
      usedAudio = mergeAudioConstraints(constraints.audio, deviceId);
      effective = { ...constraints, audio: usedAudio };
    }
    // Voice processing off: take the microphone natively, the camera (if any) from WebKit alone.
    if (constraints?.audio && !getCallPrefs().echoCancellation && nativeMicAvailable()) {
      const deviceId = await getPreferredInputId(devices);
      let mic: MediaStreamTrack | undefined;
      try {
        mic = await openNativeMic(await preferredNativeMic(devices, deviceId));
      } catch (e) {
        diag(
          `native microphone unavailable, using WebKit: ${
            e instanceof Error ? e.message : String(e)
          }`
        );
      }
      if (mic) {
        let nativeStream: MediaStream;
        try {
          const camera = constraints.video
            ? await original({ video: constraints.video })
            : undefined;
          nativeStream = new MediaStream([mic, ...(camera?.getVideoTracks() ?? [])]);
        } catch (e) {
          mic.stop();
          diag(
            `getUserMedia(video) failed: ${
              e instanceof Error ? `${e.name}: ${e.message}` : String(e)
            }`
          );
          throw e;
        }
        diag(
          `getUserMedia(${wants}) ok native mic tracks=${nativeStream
            .getTracks()
            .map((t) => t.kind)
            .join(',')}`
        );
        try {
          return await soundboard.mixInto(nativeStream, usedAudio);
        } catch (e) {
          // the plain microphone ended as well: the camera goes on alone, the call reopens the mic
          if (e instanceof MicSetupError) return withoutFailedMic(nativeStream, e, micLost);
          // eslint-disable-next-line no-console
          console.warn('[soundboard] using the plain microphone:', e);
          return nativeStream;
        }
      }
    }
    let stream: MediaStream;
    try {
      try {
        stream = await original(effective);
      } catch (e) {
        // The chosen microphone refused to open: use whatever Element Call asked for instead.
        if (!withDevice || !constraints?.audio) throw e;
        diag(
          `preferred microphone failed, using default: ${e instanceof Error ? e.name : String(e)}`
        );
        usedAudio = mergeAudioConstraints(constraints.audio);
        stream = await original({ ...constraints, audio: usedAudio });
      }
    } catch (e) {
      diag(
        `getUserMedia(${wants}) failed: ${
          e instanceof Error ? `${e.name}: ${e.message}` : String(e)
        }`
      );
      if (constraints?.audio) reportMicFailure(e).catch(() => undefined);
      throw e;
    }
    diag(
      `getUserMedia(${wants}) ok tracks=${stream
        .getTracks()
        .map((t) => t.kind)
        .join(',')}`
    );
    if (constraints?.audio) {
      // Report the constraints that succeeded, including after a preferred-mic fallback.
      // Missing settings do not prove that the browser honored or rejected a processing flag.
      const track = stream.getAudioTracks()[0];
      logMicSettings('mic', usedAudio, track?.getSettings?.() ?? {});
      reportMicOpened().catch(() => undefined);
    }
    if (!constraints?.audio) return stream;
    try {
      return await soundboard.mixInto(stream, usedAudio);
    } catch (e) {
      // the plain microphone ended as well: the camera goes on alone, the call reopens the mic
      if (e instanceof MicSetupError) return withoutFailedMic(stream, e, micLost);
      // Never break the call over the soundboard: fall back to the plain microphone.
      // eslint-disable-next-line no-console
      console.warn('[soundboard] using the plain microphone:', e);
      return stream;
    }
  };
  // Remember the microphone tracks handed to this call page, so leaving the call can release them
  // even when the page is removed before it stops them itself (native microphone, mixer, RNNoise).
  const wrapped = devices.getUserMedia;
  devices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
    const stream = await wrapped(constraints);
    if (win) {
      const tracks = callMicTracks.get(win) ?? new Set<MediaStreamTrack>();
      stream.getAudioTracks().forEach((track) => tracks.add(track));
      callMicTracks.set(win, tracks);
    }
    return stream;
  };
  devices.__cinnySoundboard = true;
};

const callMicTracks = new WeakMap<Window, Set<MediaStreamTrack>>();

/** Stops every microphone track this call page got (stopping a mixed track also ends its mixer). */
export const releaseCallMicrophones = (win: Window | null | undefined): void => {
  if (!win) return;
  // a hint about the microphone belongs to the call that ends here
  clearMicProblem();
  const tracks = callMicTracks.get(win);
  if (!tracks) return;
  callMicTracks.delete(win);
  tracks.forEach((track) => {
    try {
      track.stop();
    } catch {
      // already gone
    }
  });
};

export const useSoundboard = (): Snapshot =>
  useSyncExternalStore(soundboard.subscribe, soundboard.getSnapshot);

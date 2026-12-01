import { installVideoCodecPreference } from './codecPreference';
import {
  ClientEvent,
  KnownMembership,
  MatrixClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSession';
import {
  ClientWidgetApi,
  IRoomEvent,
  IWidget,
  Widget,
  WidgetApiFromWidgetAction,
  WidgetApiToWidgetAction,
  WidgetDriver,
} from 'matrix-widget-api';
import { CallWidgetDriver } from './CallWidgetDriver';
import { trimTrailingSlash } from '../../utils/common';
import {
  ElementCallIntent,
  ElementCallThemeKind,
  ElementMediaStateDetail,
  ElementWidgetActions,
} from './types';
import { CallControl } from './CallControl';
import { CallControlState } from './CallControlState';
import { installScreenShareAudio, screenShareAudio } from './screenShareAudio';
import { installContextMenuGuard } from '../contextMenu';
import { installCallFrameMenu } from '../callFrameMenu';
import { installSoundboard, releaseCallMicrophones } from './soundboard';
import { installLocalSpeaking, stopLocalSpeaking } from './localSpeaking';
import { installCameraChoice } from './cameraDevices';
import { installCallTheme } from './callTheme';
import { installScreenShareGrid } from './screenShareGrid';
import { installVoiceBoost } from './voiceBoost';
import { getAudioPrefs } from './audioDevices';
import { installUserVolumeMemory } from './userVolume';
import {
  onPeerConnectionCreated,
  startReceiveWatch,
  startVideoReceiveWatch,
  trackPeerConnections,
} from './streamStats';
import { installE2eeWatch } from './e2eeWatch';
import {
  countTiles,
  createJoinTimer,
  isLivekitTokenRequest,
  JoinTimer,
  watchLivekitSignal,
  watchMediaConnected,
} from './joinTiming';
import { createThemeSync, ThemeSync } from './callThemeSync';
import { diag } from '../diagnostics';
import { createToDeviceBuffer, ToDeviceBuffer } from './toDeviceBuffer';
import {
  CALL_KEYS_EVENT_TYPE,
  callKeySlot,
  createEndedKeyHold,
  createMembershipHistory,
  KeyMembership,
  createToDeviceRetry,
  isCallKeyForOtherRoom,
  ToDeviceRetry,
  ToDeviceRetryEntry,
} from './toDeviceRetry';

/** How long a hung-up call page may take to send its leave event before it is removed. */
const LEAVE_GRACE_MS = 5000;

export class CallEmbed {
  private mx: MatrixClient;

  public readonly call: ClientWidgetApi;

  public readonly iframe: HTMLIFrameElement;

  public readonly room: Room;

  /** The call encrypts its media (Element Call's `perParticipantE2EE`, from the room at join). */
  public readonly encrypted: boolean;

  public joined = false;

  private disposed = false;

  /** Hung up, waiting for the call page to finish leaving (see disposeAfterLeave). */
  private leaving = false;

  public readonly control: CallControl;

  private readonly container: HTMLElement;

  private readUpToMap: { [roomId: string]: string } = {}; // room ID to event ID

  private eventsToFeed = new WeakSet<MatrixEvent>();

  private readonly disposables: Array<() => void> = [];

  /** Log of the time from the join click to the first tiles (#161). */
  private readonly joinTimer: JoinTimer = createJoinTimer(diag);

  /** The call window whose LiveKit token request is being timed. */
  private tokenWatchWindow?: Window;

  /** Theme changes, held until the call page answers widget messages (#161). */
  private readonly themeSync: ThemeSync<ElementCallThemeKind>;

  // Bound once: dispose() must pass the same functions to off(), otherwise every finished call
  // kept receiving (and decrypting) events and to-device messages for its stopped widget.
  private readonly boundOnEvent = this.onEvent.bind(this);

  private readonly boundOnEventDecrypted = this.onEventDecrypted.bind(this);

  private readonly boundOnStateUpdate = this.onStateUpdate.bind(this);

  private readonly boundOnToDeviceEvent = this.onToDeviceEvent.bind(this);

  /** To-device messages (call keys) that came before the page may receive them (#161). */
  private readonly heldToDevice: ToDeviceBuffer<{ raw: IRoomEvent; encrypted: boolean }>;

  /** To-device messages (call keys) the page did not acknowledge, handed over again (toDeviceRetry). */
  private readonly toDeviceRetry: ToDeviceRetry<{ raw: IRoomEvent; encrypted: boolean }> =
    createToDeviceRetry(
      (m) => callKeySlot(m.raw),
      undefined,
      undefined,
      (m) => this.isOutdatedCallKey(m.raw)
    );

  /** Which membership each device of the call has, and had before (R3, toDeviceRetry.ts). */
  private readonly membershipHistory = createMembershipHistory();

  private toDeviceRetryTimer?: number;

  /** Keys of an ended membership, waiting for the device's next one (Q1, toDeviceRetry.ts). */
  private readonly endedKeys = createEndedKeyHold<{ raw: IRoomEvent; encrypted: boolean }>();

  private endedKeysTimer?: number;

  static getIntent(dm: boolean, ongoing: boolean, video?: boolean): ElementCallIntent {
    if (dm && ongoing) {
      return video ? ElementCallIntent.JoinExistingDM : ElementCallIntent.JoinExistingDMVoice;
    }
    if (dm) {
      return video ? ElementCallIntent.StartCallDM : ElementCallIntent.StartCallDMVoice;
    }

    if (ongoing) {
      return video ? ElementCallIntent.JoinExisting : ElementCallIntent.JoinExistingVoice;
    }
    return video ? ElementCallIntent.StartCall : ElementCallIntent.StartCallVoice;
  }

  static dmCall(intent: ElementCallIntent): boolean {
    return (
      intent === ElementCallIntent.JoinExistingDM ||
      intent === ElementCallIntent.JoinExistingDMVoice ||
      intent === ElementCallIntent.StartCallDM ||
      intent === ElementCallIntent.StartCallDMVoice
    );
  }

  static startingCall(intent: ElementCallIntent): boolean {
    return (
      intent === ElementCallIntent.StartCallDM ||
      intent === ElementCallIntent.StartCallDMVoice ||
      intent === ElementCallIntent.StartCall ||
      intent === ElementCallIntent.StartCallVoice
    );
  }

  static getWidget(
    mx: MatrixClient,
    room: Room,
    intent: ElementCallIntent,
    themeKind: ElementCallThemeKind
  ): Widget {
    const userId = mx.getSafeUserId();
    const deviceId = mx.getDeviceId() ?? '';
    const clientOrigin = window.location.origin;
    const widgetId = 'call-embed';

    const params = new URLSearchParams({
      widgetId,
      parentUrl: clientOrigin,
      baseUrl: mx.baseUrl,
      roomId: room.roomId,
      userId,
      deviceId,
      intent,

      skipLobby: 'true',
      confineToRoom: 'true',
      appPrompt: 'false',
      perParticipantE2EE: room.hasEncryptionStateEvent().toString(),
      lang: 'en-EN',
      theme: themeKind,
      header: 'none',
    });

    if (!room.isCallRoom() && CallEmbed.startingCall(intent)) {
      params.append('sendNotificationType', CallEmbed.dmCall(intent) ? 'ring' : 'notification');
    }

    const widgetUrl = new URL(
      `${trimTrailingSlash(import.meta.env.BASE_URL)}/public/element-call/index.html`,
      window.location.origin
    );
    widgetUrl.search = params.toString();

    const options: IWidget = {
      id: widgetId,
      creatorUserId: userId,
      name: 'Call',
      type: 'm.call',
      url: widgetUrl.href,
      waitForIframeLoad: false,
      data: {},
    };

    const widget: Widget = new Widget(options);

    return widget;
  }

  static getIframe(url: string): HTMLIFrameElement {
    const iframe = document.createElement('iframe');

    iframe.title = 'Call Embed';
    iframe.setAttribute(
      'sandbox',
      'allow-forms allow-scripts allow-same-origin allow-popups allow-modals allow-downloads'
    );
    iframe.allow = 'microphone; camera; display-capture; autoplay; clipboard-write; fullscreen;';
    iframe.allowFullscreen = true;
    // Element Call has its own join / leave / screen share / reaction sounds. Diddy plays its
    // own sound pack for these, so the call's are silenced (it reads these settings from the
    // shared localStorage when it starts).
    try {
      localStorage.setItem('matrix-setting-sound-effect-volume', '0');
      localStorage.setItem('matrix-setting-reactions-play-sound', 'false');
    } catch {
      // storage unavailable: the call's sounds stay on
    }
    iframe.src = url;

    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = 'none';

    return iframe;
  }

  constructor(
    mx: MatrixClient,
    room: Room,
    widget: Widget,
    container: HTMLElement,
    initialControlState?: CallControlState
  ) {
    const iframe = CallEmbed.getIframe(
      widget.getCompleteUrl({ currentUserId: mx.getSafeUserId() })
    );
    container.append(iframe);

    const callWidgetDriver: WidgetDriver = new CallWidgetDriver(mx, room.roomId);
    const call: ClientWidgetApi = new ClientWidgetApi(widget, iframe, callWidgetDriver);

    this.mx = mx;
    this.call = call;
    this.room = room;
    this.iframe = iframe;
    this.container = container;
    this.encrypted = CallEmbed.encryptedCall(iframe.src);

    this.themeSync = createThemeSync<ElementCallThemeKind>(
      CallEmbed.initialTheme(iframe.src),
      (name) => call.transport.send(WidgetApiToWidgetAction.ThemeChange, { name }),
      diag
    );
    this.disposables.push(this.listenEvent('ready', () => this.themeSync.ready()));
    this.heldToDevice = createToDeviceBuffer((m) => call.canReceiveToDeviceEvent(m.raw.type));
    // Capabilities approved: hand over the call keys that arrived while the page was starting.
    this.disposables.push(
      this.listenEvent('capabilitiesNotified', () => {
        this.releaseHeldToDevice();
        this.retryToDevice(true);
      })
    );
    // The page answers again: what it missed goes over now instead of after the delay.
    this.disposables.push(this.listenEvent('ready', () => this.retryToDevice(true)));
    this.disposables.push(() => {
      window.clearTimeout(this.toDeviceRetryTimer);
      window.clearTimeout(this.endedKeysTimer);
      this.toDeviceRetry.clear();
      this.membershipHistory.clear();
      this.endedKeys.clear();
    });
    // Every membership change, so a membership that ended between two looks still counts as old.
    const rtcSession = mx.matrixRTC.getRoomSession(room);
    const onMemberships = () => {
      this.refreshMemberships();
      // a rejoin's membership arrived: its key that came first goes to the page now (Q1)
      this.releaseEndedKeys();
    };
    rtcSession.on(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
    this.disposables.push(() =>
      rtcSession.off(MatrixRTCSessionEvent.MembershipsChanged, onMemberships)
    );
    this.refreshMemberships();

    const controlState = initialControlState ?? new CallControlState(true, false, true);
    this.control = new CallControl(controlState, call, iframe);
    this.control.startObserving();
    // Desktop app: give getDisplayMedia() system audio and mix soundboard clips into getUserMedia().
    // Installed as early as possible because Element Call may ask for the microphone right away;
    // both installers are idempotent, so the load handler is just a safety net.
    let receiveWatchWindow: Window | undefined;
    let stopReceiveWatch: (() => void) | undefined;
    this.disposables.push(() => stopReceiveWatch?.());
    const installMediaPatches = () => {
      // the call's peer connections: stream diagnostics and the "connection lost" sound
      trackPeerConnections(iframe.contentWindow);
      // #161: every LiveKit signal attempt (open or failed) in the join timeline
      watchLivekitSignal(iframe.contentWindow, diag);
      // E2EE worker of the call: logs decryption trouble and sets a missing decrypt flag (#74)
      installE2eeWatch(iframe.contentWindow);
      // received audio stuck near full scale (undecrypted noise) gets a log line (#74)
      this.disposables.push(startReceiveWatch(iframe.contentWindow));
      // #11: what a viewer really receives, per video, against the tile it is shown in
      const target = iframe.contentWindow;
      if (target && target !== receiveWatchWindow) {
        stopReceiveWatch?.();
        receiveWatchWindow = target;
        stopReceiveWatch = startVideoReceiveWatch(target);
      }
      installScreenShareAudio(iframe.contentWindow);
      // the call view is its own document: without this it showed the web view menu again
      installContextMenuGuard(iframe.contentWindow?.document);
      installCallFrameMenu(iframe.contentWindow?.document, iframe);
      installSoundboard(iframe.contentWindow);
      // after the soundboard: measures the microphone exactly as the call gets it (#76)
      installLocalSpeaking(iframe.contentWindow);
      // #201: the camera picked in Diddy, also switched while the call runs
      installCameraChoice(iframe.contentWindow);
      installVideoCodecPreference(iframe.contentWindow);
      // Restyle the Element Call tiles to match the app theme.
      installCallTheme(iframe.contentWindow);
      // Show all screen shares at once instead of Element Call's one-at-a-time carousel (#66).
      installScreenShareGrid(iframe.contentWindow);
      // #103: the volume / mute-for-me you give a person comes back in the next call
      installVoiceBoost(iframe.contentWindow, getAudioPrefs, () => !this.control.sound);
      // ... and your own other devices (your iPhone as camera & mic) are never played back here
      installUserVolumeMemory(iframe.contentWindow, this.mx.getSafeUserId());
      this.watchLivekitToken(iframe.contentWindow);
    };
    const earlyInstall = window.setInterval(() => {
      const target = iframe.contentWindow;
      if (target && target.location.href !== 'about:blank') {
        installMediaPatches();
        window.clearInterval(earlyInstall);
      }
    }, 5);
    window.setTimeout(() => window.clearInterval(earlyInstall), 5000);

    iframe.onload = () => {
      this.joinTimer.mark('call page loaded');
      this.control.startObserving();
      installMediaPatches();
      this.watchLivekitToken(iframe.contentWindow);
    };
    this.joinTimer.mark('widget created');
    this.watchJoin();

    let initialMediaEvent = true;
    this.disposables.push(
      this.listenAction<ElementMediaStateDetail>(ElementWidgetActions.DeviceMute, (evt) => {
        if (initialMediaEvent) {
          initialMediaEvent = false;
          this.control.applyState();
          return;
        }
        this.control.onMediaState(evt);
      })
    );

    this.start();
  }

  get roomId(): string {
    return this.room.roomId;
  }

  /** This call rings the other side (you start it in a direct message): you hear the ringback. */
  get ringsOthers(): boolean {
    try {
      return new URL(this.iframe.src).searchParams.get('sendNotificationType') === 'ring';
    } catch {
      return false;
    }
  }

  get document(): Document | undefined {
    return this.iframe.contentDocument ?? this.iframe.contentWindow?.document;
  }

  /** The theme of the call page (sent once the page answers widget messages, see callThemeSync). */
  public setTheme(theme: ElementCallThemeKind): void {
    this.themeSync.set(theme);
  }

  /** Whether the call page was told to encrypt: it is part of the widget URL. */
  private static encryptedCall(url: string): boolean {
    try {
      return new URL(url).searchParams.get('perParticipantE2EE') === 'true';
    } catch {
      return false;
    }
  }

  /** The theme the call page starts with: it is part of the widget URL. */
  private static initialTheme(url: string): ElementCallThemeKind {
    try {
      return new URL(url).searchParams.get('theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  public hangup() {
    return this.call.transport.send(ElementWidgetActions.HangupCall, {});
  }

  public onPreparing(callback: () => void) {
    return this.listenEvent('preparing', callback);
  }

  public onPreparingError(callback: (error: any) => void) {
    return this.listenEvent('error:preparing', callback);
  }

  public onReady(callback: () => void) {
    return this.listenEvent('ready', callback);
  }

  public onCapabilitiesNotified(callback: () => void) {
    return this.listenEvent('capabilitiesNotified', callback);
  }

  /** Marks the steps of a join in the log: widget handshake, join, first tiles, other people. */
  private watchJoin() {
    const timer = this.joinTimer;
    this.disposables.push(
      this.listenEvent('preparing', () => timer.mark('widget preparing')),
      this.listenEvent('ready', () => timer.mark('widget ready')),
      this.listenEvent('capabilitiesNotified', () => timer.mark('capabilities granted')),
      this.listenAction(ElementWidgetActions.JoinCall, () => timer.mark('call joined')),
      // the start of the LiveKit leg: OpenID token -> LiveKit token -> media connection
      this.listenAction(WidgetApiFromWidgetAction.GetOpenIDCredentials, () =>
        timer.mark('OpenID requested')
      ),
      onPeerConnectionCreated((pc) => {
        this.disposables.push(watchMediaConnected(pc, () => timer.mark('media connected')));
      })
    );
    let giveUp = 0;
    const poll = window.setInterval(() => {
      const tiles = countTiles(this.document);
      if (tiles > 0) timer.mark('first tile shown');
      if (tiles > 1) {
        timer.mark('another person shown');
        // Done: without this every join ended with a misleading "gave up" line.
        window.clearInterval(poll);
        window.clearTimeout(giveUp);
      }
    }, 250);
    giveUp = window.setTimeout(() => {
      window.clearInterval(poll);
      timer.mark('gave up waiting for tiles (60 s)');
    }, 60000);
    this.disposables.push(() => {
      window.clearInterval(poll);
      window.clearTimeout(giveUp);
    });
  }

  /**
   * Marks when the call page's first LiveKit token request finished, with how long it took and its
   * HTTP status where the web view reports it (0 or missing: unknown).
   */
  private watchLivekitToken(win: Window | null) {
    if (!win || win === this.tokenWatchWindow) return;
    const Observer = (win as unknown as { PerformanceObserver?: typeof PerformanceObserver })
      .PerformanceObserver;
    if (!Observer) return;
    try {
      const observer = new Observer((list) => {
        list.getEntries().forEach((entry) => {
          if (!isLivekitTokenRequest(entry.name)) return;
          const { responseStatus } = entry as PerformanceEntry & { responseStatus?: number };
          this.joinTimer.mark(
            'LiveKit token request done',
            `took ${Math.round(entry.duration)} ms${
              responseStatus ? `, HTTP ${responseStatus}` : ''
            }`
          );
        });
      });
      observer.observe({ type: 'resource', buffered: true });
      this.tokenWatchWindow = win;
      this.disposables.push(() => observer.disconnect());
    } catch (e) {
      diag(`call join: LiveKit token timing unavailable (${String(e)})`);
    }
  }

  private start() {
    // Room widgets get locked to the room they were added in
    this.call.setViewedRoomId(this.roomId);
    this.disposables.push(
      this.listenAction(ElementWidgetActions.JoinCall, this.onCallJoined.bind(this))
    );

    // The "read up to" marker starts at the newest event of the call's room. The widget is confined
    // to this room (confineToRoom), so events of other rooms are never fed to it (feedEvent).
    const ownRoom = this.mx.getRoom(this.roomId);
    const ownEvents = ownRoom?.getLiveTimeline()?.getEvents() || [];
    const newest = ownEvents[ownEvents.length - 1];
    if (newest?.getId()) this.readUpToMap[this.roomId] = newest.getId()!;

    // Attach listeners for feeding events - the underlying widget classes handle permissions for us
    this.mx.on(ClientEvent.Event, this.boundOnEvent);
    this.mx.on(MatrixEventEvent.Decrypted, this.boundOnEventDecrypted);
    this.mx.on(RoomStateEvent.Events, this.boundOnStateUpdate);
    this.mx.on(ClientEvent.ToDeviceEvent, this.boundOnToDeviceEvent);
  }

  /**
   * Ends the call from Diddy's side without cutting off the call page. Element Call reports the
   * hangup first and only then sends its leave event and disconnects; removing the page at once
   * left you in the call for others until the server's delayed leave (review, ~18 s). The page is
   * hidden and the microphone released now; the rest goes when it says Close, or after a grace time.
   */
  public disposeAfterLeave(): void {
    if (this.disposed || this.leaving) return;
    if (!this.joined) {
      this.dispose();
      return;
    }
    this.leaving = true;
    this.iframe.style.visibility = 'hidden';
    this.iframe.style.pointerEvents = 'none';
    releaseCallMicrophones(this.iframe.contentWindow);
    // now, not later: a new call may start sharing within the grace time
    screenShareAudio.stop();
    const closeAction = `action:${ElementWidgetActions.Close}`;
    let timer: number | undefined;
    const finish = () => {
      window.clearTimeout(timer);
      this.call.off(closeAction, finish);
      if (!this.disposed) this.dispose();
    };
    timer = window.setTimeout(finish, LEAVE_GRACE_MS);
    this.call.on(closeAction, finish);
  }

  /**
   * Stops the widget messaging for if it is started. Skips stopping if it is an active
   * widget.
   * @param opts
   */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.themeSync.stop();
    this.disposables.forEach((disposable) => {
      disposable();
    });
    this.call.stop();
    // before the iframe goes: its window tells whether the measured microphone is this call's
    stopLocalSpeaking(this.iframe.contentWindow);
    // the microphone (native capture, mixer, noise filter) runs in this window, not in the page
    releaseCallMicrophones(this.iframe.contentWindow);
    this.container.removeChild(this.iframe);
    this.control.dispose();
    // Release the screen-share audio session (AudioContext, WebSocket, native capture). After a
    // hangup this already happened; a later stop could end a new call's session.
    if (!this.leaving) screenShareAudio.stop();

    this.mx.off(ClientEvent.Event, this.boundOnEvent);
    this.mx.off(MatrixEventEvent.Decrypted, this.boundOnEventDecrypted);
    this.mx.off(RoomStateEvent.Events, this.boundOnStateUpdate);
    this.mx.off(ClientEvent.ToDeviceEvent, this.boundOnToDeviceEvent);

    // Clear internal state
    this.readUpToMap = {};
    this.eventsToFeed = new WeakSet<MatrixEvent>();
  }

  private onCallJoined(): void {
    this.joined = true;
  }

  private onEvent(ev: MatrixEvent): void {
    if (ev.getRoomId() !== this.roomId) return;
    this.mx.decryptEventIfNeeded(ev);
    this.feedEvent(ev);
  }

  private onEventDecrypted(ev: MatrixEvent): void {
    this.feedEvent(ev);
  }

  private onStateUpdate(ev: MatrixEvent): void {
    if (this.call === null) return;
    // confined to its room, like feedEvent
    if (ev.getRoomId() !== this.roomId) return;
    const raw = ev.getEffectiveEvent();
    this.call.feedStateUpdate(raw as IRoomEvent).catch((e) => {
      console.error('Error sending state update to widget: ', e);
    });
  }

  private async onToDeviceEvent(ev: MatrixEvent): Promise<void> {
    await this.mx.decryptEventIfNeeded(ev);
    if (ev.isDecryptionFailure()) {
      // Call keys travel as encrypted to-device messages: a failure here means that member's
      // media cannot be decrypted (frozen picture/silence) until it sends a new key (#74).
      diag(
        `call to-device from ${ev.getSender() ?? '?'} could not be decrypted (${
          ev.decryptionFailureReason ?? 'unknown'
        }); a call encryption key may be missing`
      );
      return;
    }
    const raw = ev.getEffectiveEvent() as IRoomEvent;
    // A late key of the previous call: the page drops it anyway, and queued it would take the
    // place of a valid key waiting for another try.
    if (isCallKeyForOtherRoom(raw, this.roomId)) {
      diag(`call to-device ${raw.type} from ${raw.sender ?? '?'} is for another room, ignored`);
      return;
    }
    const message = { raw, encrypted: ev.isEncrypted() };
    const membership = this.classifyCallKey(raw);
    // A late key of a membership the device has replaced (fast rejoin): the page would set it for
    // the new membership and push out the right key (R3).
    if (membership === 'replaced') {
      diag(
        `call to-device ${raw.type} from ${raw.sender ?? '?'} is for an old membership, ignored`
      );
      return;
    }
    // Its membership ended and none runs now: Android and iOS rejoin with the same member.id, so
    // this may be the fresh key of a rejoin whose membership is still on its way. It waits for the
    // next membership change or a short time, and is never dropped for that alone (Q1).
    if (membership === 'ended') {
      diag(`call to-device ${raw.type} from ${raw.sender ?? '?'} waits for its membership`);
      this.endedKeys.hold(message, Date.now());
      this.scheduleEndedKeys();
      return;
    }
    await this.forwardToDevice(message);
  }

  /** Hands a message on: held while the page may not receive it yet, else to the page. */
  private async forwardToDevice(message: { raw: IRoomEvent; encrypted: boolean }): Promise<void> {
    if (this.heldToDevice.hold(message)) {
      diag(`call to-device ${message.raw.type} held until the call page may receive it`);
      return;
    }
    await this.handToPage(this.toDeviceRetry.track(message));
  }

  private releaseEndedKeys(): void {
    if (this.disposed || this.endedKeys.size() === 0) return;
    const { deliver, drop } = this.endedKeys.release(Date.now(), (m) =>
      this.classifyCallKey(m.raw)
    );
    if (drop.length > 0) {
      diag(`call to-device: ${drop.length} waiting key(s) of a replaced membership dropped`);
    }
    if (deliver.length > 0) {
      diag(`call to-device: handing ${deliver.length} waiting key(s) to the call page`);
      deliver.reduce(
        (previous, message) => previous.then(() => this.forwardToDevice(message)),
        Promise.resolve()
      );
    }
    this.scheduleEndedKeys();
  }

  private scheduleEndedKeys(): void {
    window.clearTimeout(this.endedKeysTimer);
    this.endedKeysTimer = undefined;
    const next = this.endedKeys.nextDueAt();
    if (next === undefined || this.disposed) return;
    this.endedKeysTimer = window.setTimeout(
      () => this.releaseEndedKeys(),
      Math.max(0, next - Date.now())
    );
  }

  /**
   * Hands a to-device message to the call page. Not acknowledged (the page is still starting, or
   * busy), a call key may not have arrived: it waits in toDeviceRetry and goes over again later
   * (2 s, growing up to 60 s, six tries) or as soon as the page signals ready. A key that did
   * arrive is simply set again. A startup "Request timed out" was reproduced with a theme message
   * sent before the page listened (see callThemeSync), independently of this.
   *
   * The page keeps the key that reached it last per slot, so an older key must never follow a
   * newer one of its slot: `begin` refuses it once a newer one arrived (also for a retry batch
   * taken out of the queue earlier), and nothing is awaited between that check and the hand-over
   * (feedToDevice posts the message synchronously).
   */
  private async handToPage(
    entry: ToDeviceRetryEntry<{ raw: IRoomEvent; encrypted: boolean }>
  ): Promise<void> {
    if (this.disposed) return;
    const { raw, encrypted } = entry.message;
    if (!this.toDeviceRetry.begin(entry)) {
      diag(`call to-device ${raw.type} not handed over: a newer key or membership replaced it`);
      return;
    }
    try {
      await this.call.feedToDevice(raw, encrypted);
      this.toDeviceRetry.delivered(entry);
      if (entry.attempts > 0) {
        diag(`call to-device ${raw.type} arrived on try ${entry.attempts + 1}`);
      }
    } catch (e) {
      if (this.disposed) return;
      const outcome = this.toDeviceRetry.failed(entry, Date.now());
      if (outcome === 'retry') {
        diag(
          `call to-device ${raw.type} not acknowledged by the call page (${String(
            e
          )}), retrying (try ${entry.attempts + 1})`
        );
        this.scheduleToDeviceRetry();
      } else {
        const why =
          outcome === 'replaced'
            ? 'a newer key replaced it'
            : outcome === 'outdated'
            ? 'its membership was replaced'
            : 'tried enough';
        diag(`call to-device ${raw.type} not acknowledged, given up (${why}): ${String(e)}`);
      }
    }
  }

  private refreshMemberships(): void {
    try {
      const { memberships } = this.mx.matrixRTC.getRoomSession(this.room);
      this.membershipHistory.update(
        memberships.flatMap((m) => {
          try {
            return [{ userId: m.sender, deviceId: m.deviceId, memberId: m.memberId }];
          } catch {
            return []; // a membership kind without a member id
          }
        })
      );
    } catch (e) {
      diag(`call: memberships not readable (${String(e)})`);
    }
  }

  private classifyCallKey(raw: IRoomEvent): KeyMembership {
    if (raw.type !== CALL_KEYS_EVENT_TYPE) return 'current';
    this.refreshMemberships();
    return this.membershipHistory.classifyKey(raw);
  }

  /** Only a key of a replaced membership is outdated; one of an ended membership is not (Q1). */
  private isOutdatedCallKey(raw: IRoomEvent): boolean {
    return this.classifyCallKey(raw) === 'replaced';
  }

  private scheduleToDeviceRetry(): void {
    window.clearTimeout(this.toDeviceRetryTimer);
    this.toDeviceRetryTimer = undefined;
    const next = this.toDeviceRetry.nextDueAt();
    if (next === undefined || this.disposed) return;
    this.toDeviceRetryTimer = window.setTimeout(
      () => this.retryToDevice(false),
      Math.max(0, next - Date.now())
    );
  }

  /** Hands the waiting messages over again: the due ones, or all when the page is ready. */
  private retryToDevice(all: boolean): void {
    if (this.disposed) return;
    const entries = all ? this.toDeviceRetry.takeAll() : this.toDeviceRetry.takeDue(Date.now());
    this.scheduleToDeviceRetry();
    if (entries.length === 0) return;
    diag(`call to-device: handing ${entries.length} unacknowledged message(s) over again`);
    // in order: an older key of a slot must not overtake a newer one
    entries
      .reduce((previous, entry) => previous.then(() => this.handToPage(entry)), Promise.resolve())
      .finally(() => this.scheduleToDeviceRetry());
  }

  private releaseHeldToDevice(): void {
    const held = this.heldToDevice.take();
    if (held.length === 0 || this.disposed) return;
    diag(`call to-device: handing ${held.length} held message(s) to the call page`);
    held.forEach((message) => {
      this.handToPage(this.toDeviceRetry.track(message));
    });
  }

  /**
   * Determines whether the event has a relation to an unknown parent.
   */
  private relatesToUnknown(ev: MatrixEvent): boolean {
    // Replies to unknown events don't count
    if (!ev.relationEventId || ev.replyEventId) return false;
    const room = this.mx.getRoom(ev.getRoomId());
    return room === null || !room.findEventById(ev.relationEventId);
  }

  /**
   * Advances the "read up to" marker for a room to a certain event. No-ops if
   * the event is before the marker.
   * @returns Whether the "read up to" marker was advanced.
   */
  private advanceReadUpToMarker(ev: MatrixEvent): boolean {
    const evId = ev.getId();
    if (evId === undefined) return false;
    const roomId = ev.getRoomId();
    if (roomId === undefined) return false;
    const room = this.mx.getRoom(roomId);
    if (room === null) return false;

    const upToEventId = this.readUpToMap[ev.getRoomId()!];
    if (!upToEventId) {
      // There's no marker yet; start it at this event
      this.readUpToMap[roomId] = evId;
      return true;
    }

    // Small optimization for exact match (skip the search)
    if (upToEventId === evId) return false;

    // Timelines are most recent last, so reverse the order and limit ourselves to 100 events
    // to avoid overusing the CPU.
    const timeline = room.getLiveTimeline();
    const events = [...timeline.getEvents()].reverse().slice(0, 100);
    function isRelevantTimelineEvent(timelineEvent: MatrixEvent): boolean {
      return timelineEvent.getId() === upToEventId || timelineEvent.getId() === ev.getId();
    }
    const possibleMarkerEv = events.find(isRelevantTimelineEvent);
    if (possibleMarkerEv?.getId() === upToEventId) {
      // The event must be somewhere before the "read up to" marker
      return false;
    }
    if (possibleMarkerEv?.getId() === ev.getId()) {
      // The event is after the marker; advance it
      this.readUpToMap[roomId] = evId;
      return true;
    }

    // We can't say for sure whether the widget has seen the event; let's
    // just assume that it has
    return false;
  }

  /**
   * Determines whether the event comes from a room that we've been invited to
   * (in which case we likely don't have the full timeline).
   */
  private isFromInvite(ev: MatrixEvent): boolean {
    const room = this.mx.getRoom(ev.getRoomId());
    return room?.getMyMembership() === KnownMembership.Invite;
  }

  private feedEvent(ev: MatrixEvent): void {
    if (this.call === null) return;
    // Every event of every room arrives here, and the marker check below copies the room's
    // timeline each time. The widget is confined to its room and would drop the others anyway.
    if (ev.getRoomId() !== this.roomId) return;
    if (
      // If we had decided earlier to feed this event to the widget, but
      // it just wasn't ready, give it another try
      this.eventsToFeed.delete(ev) ||
      // Skip marker timeline check for events with relations to unknown parent because these
      // events are not added to the timeline here and will be ignored otherwise:
      // https://github.com/matrix-org/matrix-js-sdk/blob/d3dfcd924201d71b434af3d77343b5229b6ed75e/src/models/room.ts#L2207-L2213
      this.relatesToUnknown(ev) ||
      // Skip marker timeline check for rooms where membership is
      // 'invite', otherwise the membership event from the invitation room
      // will advance the marker and new state events will not be
      // forwarded to the widget.
      this.isFromInvite(ev) ||
      // Check whether this event would be before or after our "read up to" marker. If it's
      // before, or we can't decide, then we assume the widget will have already seen the event.
      // If the event is after, or we don't have a marker for the room,
      // then the marker will advance and we'll send it through.
      // This approach of "read up to" prevents widgets receiving decryption spam from startup or
      // receiving ancient events from backfill and such.
      this.advanceReadUpToMarker(ev)
    ) {
      // If the event is still being decrypted, remember that we want to
      // feed it to the widget (even if not strictly in the order given by
      // the timeline) and get back to it later
      if (ev.isBeingDecrypted() || ev.isDecryptionFailure()) {
        this.eventsToFeed.add(ev);
      } else {
        const raw = ev.getEffectiveEvent();
        this.call.feedEvent(raw as IRoomEvent).catch((e) => {
          console.error('Error sending event to widget: ', e);
        });
      }
    }
  }

  public listenAction<T>(type: string, callback: (event: CustomEvent<T>) => void) {
    return this.listenEvent(`action:${type}`, callback);
  }

  public listenEvent<T>(type: string, callback: (event: T) => void) {
    this.call.on(type, callback);
    return () => {
      this.call.off(type, callback);
    };
  }
}

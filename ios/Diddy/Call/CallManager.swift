import AVFoundation
import Combine
import Foundation
import LiveKit
import MatrixRustSDK
import Security
import UIKit

/// Someone in the voice channel, shaped for the UI.
struct CallMember: Identifiable {
    let id: String
    let userId: String
    var name: String
    var avatarUrl: String?
    let isLocal: Bool
    var isSpeaking: Bool
    var microphoneOn: Bool
    var screenShare: LiveKit.VideoTrack?
    var camera: LiveKit.VideoTrack?
    /// In the call according to Matrix, but not connected to the media server (yet).
    var isConnecting = false
    /// A desktop user dictates to an AI agent right now: shown as "Redet mit Agent" on any tile.
    var talkingToAgent = false
    /// The share has its own sound (so the stream volume applies).
    var shareHasAudio = false
}

extension CallMember: Equatable {
    /// Video tracks are the same when they are the same object.
    static func == (a: CallMember, b: CallMember) -> Bool {
        a.id == b.id && a.userId == b.userId && a.name == b.name && a.avatarUrl == b.avatarUrl
            && a.isLocal == b.isLocal && a.isSpeaking == b.isSpeaking && a.microphoneOn == b.microphoneOn
            && a.isConnecting == b.isConnecting && a.talkingToAgent == b.talkingToAgent
            && a.shareHasAudio == b.shareHasAudio
            && sameTrack(a.screenShare, b.screenShare) && sameTrack(a.camera, b.camera)
    }

    private static func sameTrack(_ a: LiveKit.VideoTrack?, _ b: LiveKit.VideoTrack?) -> Bool {
        switch (a, b) {
        case (nil, nil): return true
        case let (a?, b?): return (a as AnyObject) === (b as AnyObject)
        default: return false
        }
    }
}

/// A join that waits for "Leave your current call?" (desktop `call-switch`).
struct CallSwitchRequest: Identifiable {
    let id = UUID()
    let account: MatrixAccount
    let roomId: String
    let roomName: String
    let currentName: String
    let action: CallSwitchText.Action
    let showCallScreen: Bool
}

@MainActor
final class CallManager: ObservableObject {
    /// Set while the person is asked whether to leave the running call for another one.
    @Published var switchRequest: CallSwitchRequest?
    @Published private(set) var current: CallSession? {
        didSet {
            // The call takes the audio session over and keeps the app running itself.
            if current != nil { BackgroundKeepAlive.shared.stop(deactivate: false) }
            // Anything that shows secrets hides them while the screen goes out (ScreenShareNotice).
            shareObserver = current?.$screenMayBeSent.removeDuplicates().sink { [weak self] sharing in
                self?.refreshCallFlags(currentSharing: sharing)
            }
            refreshCallFlags()
        }
    }
    /// The running call is sending this device's screen (the whole screen or Diddy alone), or a
    /// call that is hanging up may still send it.
    @Published private(set) var sharingScreen = false
    private var shareObserver: AnyCancellable?
    /// Calls that hang up, with whether they shared the screen, until their capture has stopped:
    /// LiveKit's audio engine still runs (app sounds keep off the audio session) and the screen
    /// may still go out (secrets stay hidden).
    private var closingCalls: [ObjectIdentifier: Bool] = [:] {
        didSet { refreshCallFlags() }
    }
    /// The media teardown of the last call that ended; a new call starts only once it is over.
    /// The rest of hanging up (telling the computer, taking the membership back) goes on apart
    /// from it (R5): a slow homeserver must not hold up the next call.
    private var teardown: Task<Void, Never>?
    /// Joins and leaves in the order they came: a join that waited for the last call to end
    /// starts only if nothing newer came meanwhile.
    private var requests = CallRequestGate()

    private func refreshCallFlags(currentSharing: Bool? = nil) {
        let inCall = current != nil || !closingCalls.isEmpty
        if Sounds.shared.inCall != inCall { Sounds.shared.inCall = inCall }
        let sharing = (currentSharing ?? current?.screenMayBeSent ?? false) || closingCalls.values.contains(true)
        if sharingScreen != sharing { sharingScreen = sharing }
    }
    @Published private(set) var incoming: IncomingCall?
    @Published var error: String?
    /// Shows the call full screen; set when a call starts somewhere that has no call UI of its own.
    @Published var showCallScreen = false
    /// Switches to the account a call came in on, since the call screen shows the active account.
    var onAnswer: ((MatrixAccount) async -> Void)?

    private let incomingWindow = IncomingCallWindow()
    private var ringTimeout: Task<Void, Never>?
    /// Calls that have rung already, until they end. Declining must not ring again on the next update.
    private var rungRooms: Set<String> = []
    /// How long a call rings: the lifetime every notification we send and Element Call's carry.
    private static let ringSeconds: UInt64 = 30

    /// Joins like `join`, but asks first when another call is running (the alert is `.callSwitchAlert`).
    func requestJoin(account: MatrixAccount, roomId: String, roomName: String, showCallScreen present: Bool = false) async {
        guard let running = current, running.roomId != roomId else {
            await join(account: account, roomId: roomId, roomName: roomName, showCallScreen: present)
            return
        }
        let direct = account.summary(for: roomId)?.isDirect ?? false
        switchRequest = CallSwitchRequest(
            account: account, roomId: roomId, roomName: roomName, currentName: running.roomName,
            action: direct ? .call : .join, showCallScreen: present
        )
    }

    /// "Leave and join": the person said yes to the request.
    func confirmSwitch(_ request: CallSwitchRequest) async {
        switchRequest = nil
        await join(account: request.account, roomId: request.roomId, roomName: request.roomName, showCallScreen: request.showCallScreen)
    }

    func join(account: MatrixAccount, roomId: String, roomName: String, showCallScreen present: Bool = false,
              companion: CallSession.Companion? = nil) async {
        if current?.roomId == roomId, companion == nil {
            if present { showCallScreen = true }
            return
        }
        if incoming?.roomId == roomId { endRinging() }
        let request = requests.next()
        // The old call ends first, also when another join or a leave comes meanwhile: then that
        // one is newer and this join does not start (no session left running unseen).
        await endCurrent()?.value
        guard requests.isLatest(request), current == nil else { return }
        // Ending the last call can outlast the computer's wait: its media must not start then.
        if let companion, !companion.mayStartMedia {
            DiagLog.shared.write("companion: join dropped, the computer stopped waiting or called it off")
            error = "Your computer stopped waiting. Ask again from the computer."
            return
        }
        guard let room = account.room(roomId) else {
            error = L("ios.errorsExtra.joinTheChannelFirst")
            return
        }
        let session = CallSession(account: account, room: room, roomName: roomName)
        session.companion = companion
        // Each leaves only this session: a newer join that started meanwhile is not dropped (leave(only:)).
        session.onDropped = { [weak self, weak session] in
            guard let self, let session, self.current === session else { return }
            DiagLog.shared.write("call: connection to the voice server lost")
            self.error = L("ios.errorsExtra.theConnectionToTheVoiceServerWasLost")
            Sounds.shared.play(.connectionLost)
            Task { await self.leave(silently: true, only: session) }
        }
        session.onCompanionComputerGone = { [weak self, weak session] in
            guard let self, let session, self.current === session else { return }
            self.error = L("ios.errorsExtra.yourComputerIsNoLongerInTheCallSoThisIphoneLeftToo")
            Task { await self.leave(only: session) }
        }
        session.onDeclined = { [weak self, weak session] userId in
            guard let self, let session, self.current === session else { return }
            self.error = "\(account.name(of: userId)) declined the call."
            Sounds.shared.play(.callDeclined)
            Task { await self.leave(silently: true, only: session) }
        }
        current = session
        if present { showCallScreen = true }
        DiagLog.shared.write("call: joining")
        do {
            try await session.connect()
            // Hung up or replaced right as it connected: no joined sound, nobody rung.
            guard CallConnectRule.announcesJoin(isCurrent: current === session, closed: session.isClosed) else {
                DiagLog.shared.write("call: connected, but left meanwhile")
                return
            }
            DiagLog.shared.write("call: connected")
            Sounds.shared.play(.callJoined)
            if let companion = session.companion {
                // the deadline may have passed while connecting: the computer no longer waits
                guard companion.mayStartMedia else {
                    DiagLog.shared.write("companion: connected after the computer stopped waiting, leaving")
                    self.error = "Your computer stopped waiting. Ask again from the computer."
                    await leave(silently: true, only: session)
                    return
                }
                // the computer is in the call already: nobody needs to be rung
                guard await session.startCompanion() else {
                    DiagLog.shared.write("companion: nothing started, leaving")
                    self.error = "Your computer stopped waiting. Ask again from the computer."
                    await leave(silently: true, only: session)
                    return
                }
            } else {
                await session.notifyRoom()
            }
        } catch {
            // Hung up while connecting (connect() throws CancellationError): no error to show.
            if session.isClosed || current !== session {
                DiagLog.shared.write("call: left while connecting")
                return
            }
            DiagLog.shared.write("call: join failed: \(error.friendlyMessage)")
            self.error = error.friendlyMessage
            await endCurrent()?.value
        }
    }

    /// - Parameter expected: leave only while this session is the running call (callbacks of a
    ///   call that may have been replaced meanwhile); checked right before a newer join is dropped.
    func leave(silently: Bool = false, only expected: CallSession? = nil) async {
        if let expected, current !== expected { return }
        // Also stops a join that still waits for the last call to end.
        _ = requests.next()
        guard current != nil, let ending = endCurrent() else { return }
        await ending.value
        if !silently { Sounds.shared.play(.callLeft) }
    }

    /// Hangs up the running call and gives back its teardown (or the last one still running).
    /// Everything the call sends stops first; only then do app sounds get the audio session back
    /// and secrets show again, and only then is the membership taken back.
    @discardableResult
    private func endCurrent() -> Task<Void, Never>? {
        guard let session = current else { return teardown }
        let id = ObjectIdentifier(session)
        closingCalls[id] = session.screenMayBeSent
        current = nil
        showCallScreen = false
        DiagLog.shared.write("call: leaving")
        Soundboard.shared.stop()
        // At once, so a connect() that is still running stops at its next step.
        session.beginClosing()
        let media = Task { [weak self] in
            await session.stopMedia()
            self?.closingCalls[id] = nil
            // Nothing goes out any more and the call let go of the audio session: in the background,
            // keep running for notifications now, not only after the homeserver answered below.
            BackgroundKeepAlive.shared.refresh()
        }
        // The homeserver part runs on without anyone waiting for it. Its empty membership took
        // its place in line when hanging up began (beginClosing), so a next call in the same
        // room writes after it, and an old `{}` can never clear the new membership.
        Task {
            await media.value
            await session.disconnect()
            DiagLog.shared.write("call: left")
            BackgroundKeepAlive.shared.refresh()
        }
        teardown = media
        return media
    }

    // MARK: Ringing

    /// Rings when someone starts a call in a direct message. Reads room state rather than waiting
    /// for the notification event, so it also works when that event cannot be decrypted (yet).
    func roomsChanged(account: MatrixAccount, from old: [String: RoomSummary], to new: [RoomSummary]) {
        for room in new where room.isDirect && !room.isSpace && room.isJoined {
            let others = room.callParticipants.filter { $0 != account.userId }
            if others.isEmpty { rungRooms.remove(room.id) }
            if let ringing = incoming, ringing.roomId == room.id {
                // Everyone left, or you picked up on another device.
                if others.isEmpty || room.callParticipants.contains(account.userId) { endRinging() }
                continue
            }
            let hadOthers = old[room.id]?.callParticipants.contains { $0 != account.userId } ?? false
            guard let caller = others.first, !hadOthers, account.canRing,
                  incoming == nil, current?.roomId != room.id, !rungRooms.contains(room.id),
                  !room.callParticipants.contains(account.userId) else { continue }
            startRinging(account: account, roomId: room.id, callerId: caller)
        }
    }

    private func startRinging(account: MatrixAccount, roomId: String, callerId: String) {
        rungRooms.insert(roomId)
        account.resolveProfiles([callerId], in: roomId)
        let call = IncomingCall(account: account, roomId: roomId, callerId: callerId)
        call.onCancelled = { [weak self, weak call] in
            guard let self, let call, self.incoming === call else { return }
            self.endRinging()
        }
        incoming = call
        // In the background a notification rings instead: it follows the silent switch.
        let announced = LocalNotifications.shared.announceCall(account: account, roomId: roomId, name: call.name)
        // Do not disturb: the call stays on screen, but nothing rings (desktop #71).
        if !announced && !DoNotDisturb.silencesSound(.incomingCall, status: PresenceStore.of(account).ownStatus) {
            Sounds.shared.startRinging()
        }
        incomingWindow.show(call, manager: self)
        Task { await call.watchTimeline() }
        ringTimeout = Task { [weak self, weak call] in
            try? await Task.sleep(nanoseconds: Self.ringSeconds * 1_000_000_000)
            guard !Task.isCancelled, let self, let call, self.incoming === call else { return }
            self.endRinging()
        }
    }

    private func endRinging() {
        ringTimeout?.cancel()
        Sounds.shared.stopLoop()
        if let call = incoming { LocalNotifications.shared.removeCall(account: call.account, roomId: call.roomId) }
        incoming?.stopWatching()
        incoming = nil
        incomingWindow.hide()
    }

    func answerIncoming() {
        guard let call = incoming else { return }
        let account = call.account
        let roomId = call.roomId
        let name = call.name
        endRinging()
        Task {
            await onAnswer?(account)
            await join(account: account, roomId: roomId, roomName: name, showCallScreen: true)
        }
    }

    func declineIncoming() async {
        guard let call = incoming else { return }
        endRinging()
        await call.decline()
    }
}

/// A voice channel connection: MatrixRTC membership (`org.matrix.msc3401.call.member`, the
/// legacy session format Element Call 0.20 uses by default), LiveKit media, and Element Call's
/// per-participant media encryption keys over encrypted to-device messages.
@MainActor
final class CallSession: NSObject, ObservableObject {
    @Published private(set) var members: [CallMember] = []
    /// Screen shares of others you opened with Watch (#206), by LiveKit identity. The others show
    /// as a card: no video view, so adaptive stream pauses the picture on the server, and their
    /// sound is switched off. Local to you; a share that ends starts as a card the next time.
    @Published private(set) var watchedShares: Set<String> = []
    @Published private(set) var state: String = "Connecting…"
    @Published private(set) var connected = false
    @Published private(set) var microphoneOn = true
    @Published private(set) var deafened = false
    @Published private(set) var cameraOn = false
    /// The camera wanted now; `cameraOn` is what LiveKit's track does (setCamera, Q3).
    private var cameraWanted = false
    /// Camera switches, one at a time.
    private let cameraSwitches = SerialTaskQueue()
    /// The cameras of this device for the camera menu (#201); filled by `loadCameras()`.
    @Published private(set) var cameras: [CameraChoice] = []
    /// The camera picked in the menu (`AVCaptureDevice.uniqueID`), kept for later calls.
    @Published private(set) var cameraId: String? = UserDefaults.standard.string(forKey: CallSession.cameraKey)
    @Published private(set) var screenSharing = false {
        didSet { updateScreenShield() }
    }
    /// The screen may go out right now: sharing, a share that is starting (LiveKit captures before
    /// its publish returns) or stopping. Secrets stay hidden while it is set (ScreenShield).
    @Published private(set) var screenMayBeSent = false
    private var screenShareStarting = false {
        didSet { updateScreenShield() }
    }
    private var screenShareStopping = false {
        didSet { updateScreenShield() }
    }
    /// Which capture paths run, from their start until their end is confirmed (one at a time).
    private var capturePaths = ScreenCapturePaths() {
        didSet { updateScreenShield() }
    }
    /// Starts and stops of the in-app share, one at a time (Q4).
    private let screenSwitches = SerialTaskQueue()
    /// The broadcast sheet is open and Diddy waits for "Diddy" to be picked there.
    @Published private(set) var awaitingBroadcast = false

    /// This iPhone is camera, microphone and/or screen of your computer in this call
    /// (CompanionProtocol.swift): it plays no sound and reports to the computer what it sends.
    struct Companion: Equatable {
        let requestId: String
        /// The computer's device id.
        let deviceId: String
        var media: CompanionProtocol.Media
        /// When the computer stops waiting for the answer (seconds since 1970).
        var deadline: Double = .infinity
        /// The computer confirms the join (`confirms_join`): nothing starts before its `confirmed`.
        var confirmsJoin = false

        /// The computer still waits and has not called it off (CompanionProtocol.mayStartMedia).
        @MainActor var mayStartMedia: Bool {
            CompanionProtocol.mayStartMedia(deadline: deadline, cancelled: CompanionService.shared.isCancelled(requestId),
                                            now: Date().timeIntervalSince1970)
        }
    }
    var companion: Companion?
    /// Checks that the computer is still in the call.
    private var companionWatch: Task<Void, Never>?
    /// Tells the computer regularly that this phone is there; apart from the check above, so a
    /// homeserver that hangs does not hold up leaving when the computer is gone.
    private var companionHeartbeat: Task<Void, Never>?
    /// When to leave because the computer is not in the call (CompanionProtocol.ComputerWatch).
    private var computerWatch: CompanionProtocol.ComputerWatch?
    /// The computer confirmed (or, an older one, never needed to): the media of the request started.
    @Published private(set) var companionMediaStarted = false
    /// The computer's latest microphone and camera wish from its controls before the media
    /// started; applied at the confirmed start (Q3).
    private var companionControlWish = CompanionProtocol.ControlWish()

    /// Joined for a computer that confirms joins, and its `confirmed` has not come yet: camera,
    /// microphone and screen may not start, from the controls neither (Q3).
    var awaitingComputer: Bool {
        CompanionProtocol.mediaHeld(confirmsJoin: companion?.confirmsJoin ?? false, started: companionMediaStarted)
    }

    /// A media start from the controls while the computer has not confirmed: refused with a hint.
    private func mediaHeldForComputer() -> Bool {
        guard awaitingComputer else { return false }
        lastError = "Waiting for your computer to confirm. Nothing is sent until then."
        return true
    }
    /// The computer was found in LiveKit under its legacy identity: LiveKit decides from then on.
    private var computerSeenInLiveKit = false
    /// Diddy is in the background: iOS pauses the camera, the computer says so.
    private var appInBackground = false
    /// The computer is no longer in the call (closed, crashed, offline): this phone leaves too.
    var onCompanionComputerGone: (() -> Void)?
    /// The share comes from the broadcast extension: the whole screen, other apps too.
    var sharingWholeScreen: Bool { broadcastPublication != nil }
    @Published private(set) var speakerOn = true
    @Published private(set) var outgoing: OutgoingRing = .none
    /// Others in the call who told us they talk to an agent (their user ids).
    @Published private(set) var agentTalkingUsers: Set<String> = []
    /// Push-to-talk is the input mode (Settings > Calls), followed during the call.
    @Published private(set) var pushToTalkMode = CallPrefs.pushToTalk
    /// The Talk button or the keyboard key is held (deafen may still keep the microphone closed).
    @Published private(set) var pushToTalkHeld = false
    private var pushToTalkGate = PushToTalkGate()
    private var pushToTalkRelease: Task<Void, Never>?
    private var pushToTalkSwitching = false
    /// A hint under the tiles that clears itself, so an old problem does not look like a current one.
    @Published var lastError: String? {
        didSet {
            errorDismissal?.cancel()
            guard lastError != nil else { return }
            errorDismissal = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 6_000_000_000)
                if !Task.isCancelled { self?.lastError = nil }
            }
        }
    }
    private var errorDismissal: Task<Void, Never>?
    var onDropped: (() -> Void)?
    var onDeclined: ((String) -> Void)?

    enum OutgoingRing { case none, ringing, noAnswer }

    let roomId: String
    let roomName: String
    let accountId: String

    private let account: MatrixAccount
    private let matrixRoom: MatrixRustSDK.Room
    let liveKitRoom: LiveKit.Room
    /// Ping, reactions, held speaking, volumes (CallLiveExtras.swift).
    let extras = CallLiveExtras()
    private let keyProvider: LiveKit.BaseKeyProvider
    /// The room is encrypted, so the media is too (Element Call's per-device keys).
    @Published private(set) var encrypted = false
    /// LiveKit identities ("@user:server:DEVICE" or hashed) whose media key has arrived and is set.
    @Published private(set) var keysFrom: Set<String> = []
    /// Every media key others sent us, set for each identity it belongs to (CallKeyLogic.swift).
    private var receivedKeys = ReceivedKeyStore()
    /// Asking the others for their keys again (a fresh membership), bounded per call.
    private var keyRecovery = KeyRecovery()
    /// Key messages that failed in a row; the next try waits longer (CallKeyLogic.resendDelayMs).
    private var keySendFailures = 0
    private var keyResend: Task<Void, Never>?
    /// Devices a key did not reach, with the key and slot meant for them (CallKeyLogic.swift).
    private var keyResendQueue = KeyResendQueue()
    /// A key rotation that is due: its fixed new key, who has it, and the deadline after which
    /// sending pauses (CallKeyLogic.swift, rolloutKey).
    private var rotation = KeyRotation(currentIndex: 0)
    /// Pauses sending when the rotation is not done in time (KeyRotation.pauseAfterMs).
    private var rotationWatch: Task<Void, Never>?
    /// Our active key slot holds a random key nobody has: nobody (the departed device included)
    /// can decrypt what we send until the new key is in use.
    @Published private(set) var sendingPaused = false
    /// LiveKit's decryption state of the others' tracks (KeyDecryption).
    private var keyDecryption = KeyDecryption()
    /// Looks again when a key has been missing long enough (MissingKeyWatch.pendingChecks).
    private var missingKeyChecks: [String: Task<Void, Never>] = [:]
    /// Set once teardown starts: late LiveKit callbacks must not touch the dying room or republish tracks.
    private var closed = false
    private var ownKey = Data()
    private var ownKeyIndex: Int32 = 0
    /// The live call devices of the room other than this one, with their membership's `created_ts`.
    private var callDevices: [CallDevice: UInt64] = [:]
    /// The devices that have our current key, with the membership they had when it was sent.
    private var keySharedWith: [CallDevice: UInt64] = [:]
    /// A key rollout runs (sending, waiting before use); calls meanwhile ask for one more round.
    private var keyRollout: Task<Void, Never>?
    private var keyRolloutAgain = false
    private var membershipCheck: Task<Void, Never>?
    private var membershipWatch: Task<Void, Never>?
    private var roomInfoHandle: TaskHandle?
    private var toDeviceHandle: TaskHandle?
    /// The whole-screen share from the broadcast extension (BroadcastReceiver.swift).
    private var broadcastReceiver: BroadcastReceiver?
    private var broadcastPublication: LiveKit.LocalTrackPublication?
    private var broadcastTimeout: Task<Void, Never>?
    /// Settings > Calls > Screen Sharing when the share started.
    private var broadcastConfig = BroadcastWire.Config.standard
    /// While the whole screen is shared: how many pictures and sounds arrive, logged every 10 s.
    private var broadcastStats: Task<Void, Never>?
    /// Diddy halted LiveKit's audio engine for an interruption and releases it afterwards.
    private var audioHeldForInterruption = false
    /// Whose media key does not arrive (CallKeyLogic.swift), for the diagnostics log.
    private var missingKeys = MissingKeyWatch()
    /// The sound of other apps goes out: it travels in the microphone track (LiveKit's mixer), so
    /// the track stays on and "muted" turns only the microphone's own channel down.
    private var sharingAppSound = false
    /// Switching the microphone and starting or stopping the shared app sound, one at a time: each
    /// awaits LiveKit, and an older step that returns late must not undo a newer one.
    private let audioSwitches = SerialTaskQueue()
    private var agentVoiceHandle: TaskHandle?
    private var reactionHandle: TaskHandle?
    private lazy var agentVoice: RemoteAgentVoiceWatcher = RemoteAgentVoiceWatcher(hooks: .init(
        roomId: roomId,
        otherMembers: { [weak self] in Set((self?.members ?? []).filter { !$0.isLocal }.map(\.userId)) },
        changed: { [weak self] in
            guard let self else { return }
            self.agentTalkingUsers = self.agentVoice.remote
            self.refreshMembers()
        }
    ))
    /// Watch together (#83): the shared YouTube video of this call (WatchTogether.swift).
    private(set) lazy var watchTogether: WatchTogetherSession = WatchTogetherSession(
        account: account,
        roomId: roomId,
        devices: { [weak self] in self?.watchDevices() ?? [] },
        isMember: { [weak self] userId in self?.members.contains(where: { $0.userId == userId }) ?? false },
        displayName: { [weak self] userId in self?.account.name(of: userId) ?? userId }
    )
    private var membershipRefresh: Task<Void, Never>?
    /// The fresh membership of the key recovery (recoverMissingKeys).
    private var membershipRecovery: Task<Void, Never>?
    /// Whether a membership write went out, so hanging up takes it back exactly once.
    private var membershipRetraction = MembershipRetraction()
    private var membershipCreatedTs: UInt64?
    private var transport: (serviceUrl: String, alias: String)?
    private var mutedBeforeDeafen = false
    /// What the person wants from the microphone, set before anything is awaited (MicWish). Each
    /// queued switch applies it as it is when its turn comes; `microphoneOn` is what LiveKit did.
    private var micWish = MicWish(wanted: true)
    private var leaving = false
    /// Stopping the capture and leaving LiveKit (beginClosing); runs once, everyone waits for it.
    private var mediaRelease: Task<Void, Never>?
    /// The empty membership of hanging up, in line from the moment hanging up began.
    private var retraction: Task<Void, Never>?
    private var observers: Set<AnyCancellable> = []
    private var membershipEventId: String?
    private var declineHandle: TaskHandle?
    private var ringTimeout: Task<Void, Never>?

    private static let memberEventType = "org.matrix.msc3401.call.member"
    private static let keysEventType = "io.element.call.encryption_keys"
    /// Same as matrix-js-sdk's default membership expiry (4 h); refreshed before it runs out.
    private static let membershipExpiryMs: UInt64 = 4 * 60 * 60 * 1000
    /// MSC4075, what Diddy desktop and Element Call send and listen for.
    private static let notificationEventType = "org.matrix.msc4075.rtc.notification"
    private static let ringLifetimeMs: UInt64 = 30_000
    /// LiveKit 2.19 stamps every frame with the key provider's current key index (2.18 always used
    /// slot 0), so a new key goes into the next slot and is used after a delay, like Element Call.
    private static let senderFollowsKeyIndex = true

    init(account: MatrixAccount, room: MatrixRustSDK.Room, roomName: String) {
        self.account = account
        self.matrixRoom = room
        self.roomId = room.id()
        self.roomName = roomName
        self.accountId = account.id
        // Element Call: per-participant keys, HKDF derivation, ratchet window 10, 256 key slots.
        keyProvider = LiveKit.BaseKeyProvider(options: LiveKit.KeyProviderOptions(
            sharedKey: false,
            ratchetWindowSize: 10,
            keyRingSize: 256,
            keyDerivationAlgorithm: .hkdf
        ))
        liveKitRoom = LiveKit.Room()
        super.init()
        liveKitRoom.add(delegate: self)
        extras.refresh = { [weak self] in self?.refreshMembers() }
        extras.applyVolumes = { [weak self] in self?.applyPlaybackVolumes() }
        // Names arrive after the first tile is drawn, and people show up in Matrix before LiveKit.
        account.$profiles.dropFirst().receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.refreshMembers() }.store(in: &observers)
        account.$rooms.dropFirst().receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.refreshMembers() }.store(in: &observers)
        refreshMembers()
    }

    var ownUserIdForUI: String { account.userId }
    private var ownUserId: String { account.userId }
    private var ownDeviceId: String { account.deviceId }
    private var ownIdentity: String { "\(ownUserId):\(ownDeviceId)" }
    private var stateKey: String { "_\(ownUserId)_\(ownDeviceId)_m.call" }
    private var ownDevice: CallDevice { CallDevice(userId: ownUserId, deviceId: ownDeviceId) }
    /// All membership writes of this device in this room, also those of earlier and later calls.
    private var membershipWrites: SerialTaskQueue {
        MembershipWrites.queue(accountId: accountId, roomId: roomId, stateKey: stateKey)
    }

    private func updateScreenShield() {
        let raised = ScreenShield.raised(sharing: screenSharing, starting: screenShareStarting,
                                         stopping: screenShareStopping, capturing: capturePaths.anyRunning)
        if screenMayBeSent != raised { screenMayBeSent = raised }
    }

    // MARK: Connect / disconnect

    func connect() async throws {
        // What does not depend on each other runs side by side (docs/performance.md #16): the
        // OpenID token for the voice server and the microphone permission are asked for while the
        // voice server is chosen, instead of one step after the other.
        let client = account.client
        async let openIdToken = client.requestOpenidToken()
        let micPermission = Task { await AVCaptureDevice.requestAccess(for: .audio) }
        encrypted = await matrixRoom.isEncrypted()
        try ensureOpen()
        let transport = try await chooseTransport()
        try ensureOpen()
        self.transport = transport
        state = "Getting voice server access…"
        let sfu = try await requestSFUConfig(serviceUrl: transport.serviceUrl, token: try await openIdToken)
        // Hung up meanwhile: nothing subscribed, nothing sent yet.
        try ensureOpen()

        agentVoiceHandle = account.client.subscribeToCustomToDeviceMessages(
            eventTypes: [AgentVoice.eventType],
            listener: ToDeviceListener { [weak self] message in
                Task { @MainActor in
                    guard let self, !self.closed, message.eventType == AgentVoice.eventType else { return }
                    self.agentVoice.receive(message: message.content, sender: message.senderId)
                }
            }
        )
        if encrypted {
            ownKey = try Self.randomKey()
            toDeviceHandle = account.client.subscribeToCustomToDeviceMessages(
                eventTypes: [Self.keysEventType],
                listener: ToDeviceListener { [weak self] message in
                    Task { @MainActor in self?.receiveKeys(message) }
                }
            )
        }

        let roomOptions = LiveKit.RoomOptions(
            // The whole screen comes from DiddyBroadcast (startWholeScreenShare) on every iOS, so
            // in-app capture stays "Only Diddy". ScreenCaptureKit (iOS 27+, only in builds with the
            // iOS 27 SDK) is used only when the app carries no extension (see sharesWholeScreen).
            defaultScreenShareCaptureOptions: LiveKit.ScreenShareCaptureOptions(
                dimensions: .h1080_169, fps: 15, appAudio: true,
                useBroadcastExtension: false, useScreenCaptureKit: !BroadcastPicker.isAvailable
            ),
            // Same as the desktop: H.264 when the server allows it; the share stays within 1080p.
            defaultAudioCaptureOptions: Self.audioCaptureOptions(),
            defaultVideoPublishOptions: LiveKit.VideoPublishOptions(preferredCodec: .h264),
            adaptiveStream: true,
            dynacast: true,
            e2eeOptions: encrypted ? LiveKit.E2EEOptions(keyProvider: keyProvider) : nil
        )
        state = "Connecting…"
        // The mixer is shared by all calls: a new one starts with the channel the wish asks for.
        LiveKit.AudioManager.shared.mixer.micVolume = MicChannel.volume(closed: false, wanted: micWish.wanted) ?? 1
        NoiseSuppression.apply()
        try await liveKitRoom.connect(url: sfu.url, token: sfu.jwt, roomOptions: roomOptions)
        // Left while still connecting: disconnect() already ran, so undo the late connect and stop.
        if closed {
            await liveKitRoom.disconnect()
            throw CancellationError()
        }

        if encrypted {
            keyProvider.setKey(keyData: ownKey, participantId: localKeyIdentity, index: ownKeyIndex)
        }
        refreshMembers()
        // Membership, keys and microphone go out together, so the others hear you sooner.
        let microphone = Task {
            // As the computer's camera only: no microphone (and no error about it).
            // Too late for the computer (it stopped waiting or called it off): nothing starts, the
            // join leaves once connected.
            // A computer that confirms joins: the microphone waits for its go-ahead (startCompanion).
            if let companion = self.companion, !companion.media.microphone || !companion.mayStartMedia || companion.confirmsJoin {
                self.micWish.set(false)
                self.microphoneOn = false
                self.applyMicChannel()
                return
            }
            // Push-to-talk: closed until Talk is held; the first press publishes the microphone.
            if self.usesPushToTalk {
                self.micWish.set(false)
                self.microphoneOn = false
                self.applyMicChannel()
                return
            }
            await self.startMicrophone(allowed: await micPermission.value)
        }
        // The key goes to the devices with a live call membership, not to whoever is in LiveKit.
        let keys = Task {
            guard self.encrypted else { return }
            await self.refreshCallDevices()
            await self.keyRollout?.value
        }
        do {
            try await sendMembership()
        } catch {
            // Hung up during the write: sendMembership took it back, this is no permission problem.
            try ensureOpen()
            throw DiddyError(L("ios.errorsExtra.youDoNotHavePermissionToJoinACallInThisRoomAnAdminHasToAllow"))
        }
        await keys.value
        try ensureOpen()
        if encrypted { watchCallDevices() }
        reactionHandle = matrixRoom.subscribeToMessageLikeEvents(
            eventType: messageLikeEventTypeFromString(s: CallReactions.eventType),
            listener: CallReactionListener { [weak self] event in
                Task { @MainActor in self?.receiveReaction(event) }
            }
        )

        await microphone.value
        try ensureOpen()
        connected = true
        state = "Voice connected"
        // Push-to-talk switched on or off in Settings during the call.
        NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in Task { await self?.pushToTalkSettingChanged() } }
            .store(in: &observers)
        watchAudioInterruptions()
        watchTogether.start()
        extras.startMeter { [weak self] in self?.microphoneOn ?? false }
        extras.startPing(room: liveKitRoom)
        applyPlaybackVolumes()
        scheduleMembershipRefresh()
        refreshMembers()
    }

    /// Hung up meanwhile (`beginClosing`): connect() stops here, like Android's `ensureOpen()`.
    private func ensureOpen() throws {
        if closed { throw CancellationError() }
    }

    /// Hanging up has begun: connect() stops, nothing rings or plays for this call any more.
    var isClosed: Bool { closed }

    /// Ends the call. Everything this device sends stops first (screen, camera, microphone,
    /// LiveKit); only then is the membership taken back, so a slow homeserver cannot keep the
    /// microphone, camera or screen going out behind a call that already says "Disconnected".
    func disconnect() async {
        await stopMedia()
        if companion != nil { await sendCompanionState(joined: false) }
        // An empty content ends our membership for everyone else, after every write still running.
        await retractMembership()
    }

    /// Stops all capture and leaves LiveKit; every caller waits for the same teardown.
    func stopMedia() async {
        beginClosing()
        await mediaRelease?.value
    }

    /// The part of hanging up that happens at once: the call counts as closed, the UI drops its
    /// tiles, the microphone's channel goes silent and the media teardown starts.
    func beginClosing() {
        leaving = true
        stopOutgoingRing()
        errorDismissal?.cancel()
        observers.removeAll()
        companionWatch?.cancel()
        companionWatch = nil
        companionHeartbeat?.cancel()
        companionHeartbeat = nil
        guard !closed else { return }
        agentVoice.leave()
        closed = true
        // Silent at once; the track itself goes when LiveKit is left (releaseMedia).
        LiveKit.AudioManager.shared.mixer.micVolume = 0
        pushToTalkRelease?.cancel()
        pushToTalkRelease = nil
        pushToTalkGate.reset()
        pushToTalkHeld = false
        // Drop every video track from the UI first, so no SwiftUIVideoView renders a track of a room
        // that is being torn down (the likely crash after leaving a call).
        members = []
        connected = false
        microphoneOn = false
        cameraOn = false
        screenSharing = false
        state = "Disconnected"
        membershipRefresh?.cancel()
        membershipRecovery?.cancel()
        keyResend?.cancel()
        rotationWatch?.cancel()
        rotationWatch = nil
        for check in missingKeyChecks.values { check.cancel() }
        missingKeyChecks = [:]
        toDeviceHandle?.cancel()
        toDeviceHandle = nil
        roomInfoHandle?.cancel()
        roomInfoHandle = nil
        membershipCheck?.cancel()
        membershipWatch?.cancel()
        keyRollout?.cancel()
        agentVoiceHandle?.cancel()
        agentVoiceHandle = nil
        watchTogether.stop()
        reactionHandle?.cancel()
        reactionHandle = nil
        extras.stop()
        mediaRelease = Task { await self.releaseMedia() }
        // In line at once, behind every write of this call and before any write of a later call
        // for the same state key; it goes out only after the media stopped.
        let release = mediaRelease
        retraction = membershipWrites.enqueue { [self] () -> Void in
            await release?.value
            guard self.membershipRetraction.takeRetraction() else { return }
            self.membershipCreatedTs = nil
            do {
                _ = try await self.matrixRoom.sendStateEventRaw(eventType: Self.memberEventType, stateKey: self.stateKey,
                                                                content: "{}", requestConfigOverride: Self.membershipRequestConfig)
            } catch {
                DiagLog.shared.write("call: membership not taken back: \(error.friendlyMessage)")
            }
        }
    }

    /// Every membership write is bounded (MembershipWrites.retryLimit / attemptTimeoutMs).
    private static var membershipRequestConfig: RequestConfigOverride {
        RequestConfigOverride(retryLimit: MembershipWrites.retryLimit, timeout: MembershipWrites.attemptTimeoutMs)
    }

    /// Local capture (screen share, camera) ends before the room goes away; leaving LiveKit ends
    /// the microphone. No homeserver request in here.
    private func releaseMedia() async {
        await endBroadcast(announce: false)
        let local = liveKitRoom.localParticipant
        _ = try? await local.setScreenShare(enabled: false)
        // The in-app capture stopped for sure (the call-level shield holds until here anyway).
        while capturePaths.isRunning(.inApp), !local.isScreenShareEnabled() { capturePaths.ended(.inApp) }
        _ = try? await local.setCamera(enabled: false)
        liveKitRoom.remove(delegate: self)
        await liveKitRoom.disconnect()
        // The room is gone, nothing goes out any more: the mixer is shared with the next call.
        LiveKit.AudioManager.shared.mixer.micVolume = 1
        // Never leave LiveKit's audio engine halted for the next call (watchAudioInterruptions).
        if audioHeldForInterruption {
            audioHeldForInterruption = false
            do {
                try LiveKit.AudioManager.shared.setEngineAvailability(LiveKit.AudioEngineAvailability.default)
            } catch {
                DiagLog.shared.write("call audio: engine not released after leaving: \(error.friendlyMessage)")
            }
        }
        // The audio session is LiveKit's: it deactivates it itself once the audio engine has stopped.
        // Deactivating it here raced with the running engine.
    }

    /// Waits for the empty membership: once, behind every write that is still running (also one
    /// that ended after hanging up), and only if a write went out at all (see beginClosing).
    private func retractMembership() async {
        await retraction?.value
    }

    // MARK: Controls

    func toggleMicrophone() async {
        // From the wish, not from LiveKit's state: a second tap while the first switch runs undoes it.
        await setMicrophone(!micWish.wanted)
    }

    /// The microphone on or off, absolutely. The wish is set before the permission prompt is
    /// awaited, so a newer switch (the computer's On and Off in quick succession) wins (Q3).
    func setMicrophone(_ enable: Bool) async {
        // Push-to-talk owns the microphone: holding Talk opens it.
        if usesPushToTalk {
            lastError = "Push to talk is on: hold Talk to speak."
            return
        }
        guard enable != micWish.wanted else { return }
        if enable, mediaHeldForComputer() { return }
        let token = requestMicrophone(enable)
        if enable {
            guard await AVCaptureDevice.requestAccess(for: .audio) else {
                micWish.failed(token: token, inEffect: microphoneOn)
                applyMicChannel()
                lastError = "Microphone access is off. Turn it on under Settings > Diddy."
                return
            }
            if deafened { deafened = false; applyDeafen() }
        }
        do {
            try await confirmMicrophone(token)
            Sounds.shared.play(enable ? .unmute : .mute)
        } catch { lastError = error.friendlyMessage }
        refreshMembers()
    }

    /// The microphone on or off for the others (R1): the wish changes at once, and turning it off
    /// silences the microphone's channel in the mixer at once, outside the queue, so an older
    /// unmute that is still waiting for LiveKit cannot make it heard. The queued step then
    /// applies the wish as it is in its turn and opens the channel only after LiveKit returned.
    private func switchMicrophone(_ enable: Bool) async throws {
        let token = requestMicrophone(enable)
        try await confirmMicrophone(token)
    }

    /// The part that awaits nothing: the wish, and silence at once when it is off.
    @discardableResult
    private func requestMicrophone(_ enable: Bool) -> Int {
        let token = micWish.set(enable)
        if !enable { applyMicChannel() }
        return token
    }

    /// The queued part (audioSwitches, one at a time with the app sound's start and stop).
    private func confirmMicrophone(_ token: Int) async throws {
        let result: Result<Void, Error> = await audioSwitches.run { [self] () -> Result<Void, Error> in
            do {
                try await self.followMicWish()
                return .success(())
            } catch {
                return .failure(error)
            }
        }
        if case .failure = result {
            micWish.failed(token: token, inEffect: microphoneOn)
            applyMicChannel()
        }
        try result.get()
    }

    /// Brings the track to the wish as it is now. While the sound of other apps is shared the
    /// track has to keep carrying it: then only the channel follows.
    private func followMicWish() async throws {
        guard !closed else { throw CancellationError() }
        let enable = micWish.wanted
        if sharingAppSound {
            if enable, !liveKitRoom.localParticipant.isMicrophoneEnabled() {
                _ = try await liveKitRoom.localParticipant.setMicrophone(enabled: true)
            }
        } else {
            _ = try await liveKitRoom.localParticipant.setMicrophone(enabled: enable)
        }
        microphoneOn = enable
        // Read after the await: a mute or deafen meanwhile keeps the channel silent.
        applyMicChannel()
    }

    /// The microphone's channel for the wish now (MicChannel); never while hanging up.
    private func applyMicChannel() {
        guard let volume = MicChannel.volume(closed: closed, wanted: micWish.wanted) else { return }
        LiveKit.AudioManager.shared.mixer.micVolume = volume
    }

    /// Discord semantics: deafen silences everyone and mutes the microphone; undeafen restores
    /// both, but stays muted if you had muted yourself before.
    func toggleDeafen() async {
        // Push-to-talk: deafen closes the microphone at once; undeafen leaves it to Talk (a held
        // button opens it again), it never brings back the state from before.
        if usesPushToTalk {
            deafened.toggle()
            if deafened { requestMicrophone(false) }
            applyDeafen()
            Sounds.shared.play(deafened ? .deafen : .undeafen)
            handlePushToTalk(pushToTalkGate.setDeafened(deafened), sound: false)
            await followPushToTalk()
            return
        }
        if !deafened { mutedBeforeDeafen = !micWish.wanted }
        deafened.toggle()
        // Undeafen never opens a microphone the computer has not confirmed yet (Q3).
        let enable = !deafened && !mutedBeforeDeafen && !awaitingComputer
        // The wish and the silence first, before anything else can run.
        let token = requestMicrophone(enable)
        applyDeafen()
        Sounds.shared.play(deafened ? .deafen : .undeafen)
        do {
            try await confirmMicrophone(token)
        } catch { lastError = error.friendlyMessage }
        refreshMembers()
    }

    // MARK: Push-to-talk

    /// Push-to-talk runs for this call: on in Settings, and not while this iPhone is your computer's
    /// microphone (the computer's push-to-talk key steers it then, through CompanionProtocol).
    var usesPushToTalk: Bool { pushToTalkMode && companion == nil }

    /// The Talk button or the keyboard key went down (true) or up (false).
    func pushToTalk(_ source: PushToTalkSource, down: Bool) {
        guard usesPushToTalk, connected, !closed else { return }
        handlePushToTalk(pushToTalkGate.set(source, down: down, releaseDelayMs: CallPrefs.pushToTalkDelayMs))
    }

    private func handlePushToTalk(_ step: PushToTalkGate.Step, sound: Bool = true) {
        pushToTalkHeld = pushToTalkGate.isHeld
        switch step {
        case .none:
            return
        case .closeAfterDelay:
            pushToTalkRelease?.cancel()
            let delay = UInt64(CallPrefs.pushToTalkDelayMs)
            pushToTalkRelease = Task { [weak self] in
                try? await Task.sleep(nanoseconds: delay * 1_000_000)
                guard !Task.isCancelled, let self else { return }
                self.handlePushToTalk(self.pushToTalkGate.releaseDelayElapsed())
            }
        case .open, .close:
            pushToTalkRelease?.cancel()
            pushToTalkRelease = nil
            if sound { Sounds.shared.play(step == .open ? .pttOn : .pttOff) }
            // The wish (and on release the silence) at once; the switch waits its turn.
            let token = requestMicrophone(step == .open)
            Task {
                do { try await confirmMicrophone(token) } catch { lastError = error.friendlyMessage }
                refreshMembers()
            }
        }
    }

    /// Brings the microphone to what push-to-talk wants. Every switch waits its turn in
    /// audioSwitches and applies the wish as it is then, so a quick press and release while the
    /// first switch still runs ends closed, not open.
    private func followPushToTalk() async {
        guard !closed, usesPushToTalk, micWish.wanted != pushToTalkGate.open else {
            refreshMembers()
            return
        }
        do {
            try await switchMicrophone(pushToTalkGate.open)
        } catch {
            lastError = error.friendlyMessage
        }
        refreshMembers()
    }

    private func pushToTalkSettingChanged() async {
        let mode = CallPrefs.pushToTalk
        guard mode != pushToTalkMode, !closed else { return }
        pushToTalkMode = mode
        pushToTalkRelease?.cancel()
        pushToTalkRelease = nil
        pushToTalkGate.reset()
        _ = pushToTalkGate.setDeafened(deafened)
        pushToTalkHeld = false
        // Switched on during the call: closed until Talk is held. Switched off: stays as it is.
        if usesPushToTalk, micWish.wanted { await followPushToTalk() }
    }

    func toggleSpeaker() {
        speakerOn.toggle()
        AudioManager.shared.isSpeakerOutputPreferred = speakerOn
    }

    static let cameraKey = "call.cameraId"

    /// The camera that is (or will be) used: the picked one, else the front camera LiveKit opens.
    var activeCameraId: String? {
        cameraId ?? cameras.first(where: { $0.name == "Front camera" })?.id ?? cameras.first?.id
    }

    /// Lists the cameras for the camera menu.
    func loadCameras() async {
        let devices = (try? await CameraCapturer.captureDevices()) ?? []
        cameras = devices.map { CameraChoice(id: $0.uniqueID, name: CameraChoice.name(for: $0)) }
    }

    /// Camera options for the picked camera, nil for the system's default (front) camera.
    private func pickedCameraOptions() async -> CameraCaptureOptions? {
        guard let cameraId,
              let device = try? await CameraCapturer.captureDevices().first(where: { $0.uniqueID == cameraId }) else { return nil }
        return CameraCaptureOptions(device: device)
    }

    /// Picks the camera (#201) and switches a running camera to it right away.
    func selectCamera(_ id: String) async {
        cameraId = id
        UserDefaults.standard.set(id, forKey: Self.cameraKey)
        guard cameraOn,
              let track = liveKitRoom.localParticipant.firstCameraPublication?.track as? LocalVideoTrack,
              let capturer = track.capturer as? CameraCapturer,
              let options = await pickedCameraOptions() else { return }
        do {
            _ = try await capturer.set(options: options)
        } catch {
            lastError = "Could not switch the camera."
        }
        refreshMembers()
    }

    /// The camera button: the opposite of what is wanted now (not of what LiveKit has done yet).
    func toggleCamera() async {
        await setCamera(!cameraWanted)
    }

    /// The camera on or off, absolutely (Q3): the wish is set before anything is awaited, and the
    /// queued steps bring LiveKit to the wish as it is in their turn. A quick On and Off (from the
    /// computer, during the companion start) ends off, and `cameraOn` shows LiveKit's track.
    func setCamera(_ on: Bool) async {
        if on, mediaHeldForComputer() { return }
        cameraWanted = on
        await cameraSwitches.run { [self] in await self.followCameraWish() }
    }

    private func followCameraWish() async {
        guard !closed else { return }
        let local = liveKitRoom.localParticipant
        let want = cameraWanted
        if want != local.isCameraEnabled() {
            do {
                let options = want ? await pickedCameraOptions() : nil
                _ = try await local.setCamera(enabled: want, captureOptions: options)
            } catch {
                if want { lastError = "The camera could not be started. Check that Diddy may use it under Settings > Diddy." }
                // nothing newer wished: the wish is what LiveKit has
                if cameraWanted == want { cameraWanted = local.isCameraEnabled() }
            }
        }
        guard !closed else { return }
        let running = local.isCameraEnabled()
        if running != cameraOn {
            cameraOn = running
            Sounds.shared.play(running ? .cameraOn : .cameraOff)
        }
        refreshMembers()
    }

    /// In-app capture. With the broadcast extension in the app (the normal case) this is ReplayKit
    /// in-app capture, which only sees Diddy itself ("Only Diddy"); the whole screen comes from the
    /// extension (`startWholeScreenShare`). Without the extension, iOS 27 builds made with the
    /// iOS 27 SDK use ScreenCaptureKit here (system picker, other apps too).
    func toggleScreenShare() async {
        guard !closed else { return }
        // What the tap means, read before anything is awaited: Start while nothing is shared.
        let wantOn = !screenSharing
        if wantOn, mediaHeldForComputer() { return }
        // One start or stop at a time (Q4): a second Start while the first still closes a waiting
        // broadcast sheet finds the share started (or starting) and does nothing.
        await screenSwitches.run { [self] in await self.switchInAppShare(wantOn) }
    }

    private func switchInAppShare(_ wantOn: Bool) async {
        guard !closed else { return }
        // The whole screen goes through the extension: its own stop (endBroadcast).
        if broadcastPublication != nil || capturePaths.isRunning(.broadcast) {
            if !wantOn { await endBroadcast(announce: true) } else { lastError = "The whole screen is being shared already." }
            return
        }
        let sharingNow = liveKitRoom.localParticipant.isScreenShareEnabled() || capturePaths.isRunning(.inApp)
        guard let enable = ScreenCapturePaths.inAppSwitch(wantOn: wantOn, sharingNow: sharingNow) else { return }
        // LiveKit starts the capture inside setScreenShare, before the publish returns: secrets are
        // hidden first, and stay hidden until the share stopped for sure or did not start. The start
        // is counted before the first await (Q4), so the extension cannot publish meanwhile either.
        if enable {
            guard capturePaths.mayStart(.inApp) else { return }
            screenShareStarting = true
            capturePaths.began(.inApp)
            // One capture path at a time (R3): a broadcast sheet that still waits is closed first.
            if broadcastReceiver != nil { await endBroadcast(announce: false) }
            guard !closed else {
                capturePaths.ended(.inApp)
                screenShareStarting = false
                return
            }
        } else {
            screenShareStopping = true
        }
        defer {
            screenShareStarting = false
            screenShareStopping = false
        }
        do {
            _ = try await liveKitRoom.localParticipant.setScreenShare(enabled: enable)
            // Hung up meanwhile: the teardown owns the share (and keeps secrets hidden until it is gone).
            guard !closed else { return }
            let sharing = liveKitRoom.localParticipant.isScreenShareEnabled()
            // Confirmed off (stopped, or the start did not take): this path is over.
            if !sharing { capturePaths.ended(.inApp) }
            if sharing != screenSharing {
                Sounds.shared.play(sharing ? .screenShareStarted : .screenShareStopped)
            } else if !sharing {
                // Cancelling the system prompt, or a device that cannot capture, ends here without an error.
                lastError = "Screen sharing did not start."
            }
            screenSharing = sharing
            if sharing {
                // "Only Diddy" pauses as soon as you leave the app: say in the log which way it went.
                let way = Self.sharesWholeScreen
                    ? "the whole screen (ScreenCaptureKit)"
                    : "only Diddy (in-app capture, pauses in other apps\(BroadcastPicker.isAvailable ? "" : "; the broadcast extension is missing from this install"))"
                DiagLog.shared.write("call: sharing \(way)")
                await applyShareSystemSound()
            }
        } catch {
            if !closed, !liveKitRoom.localParticipant.isScreenShareEnabled() { capturePaths.ended(.inApp) }
            lastError = enable ? "Screen sharing did not start: \(error.friendlyMessage)"
                               : "Screen sharing did not stop: \(error.friendlyMessage)"
        }
        refreshMembers()
    }

    /// "Stop sharing" of the sharing menu.
    func stopScreenShare() async {
        guard screenSharing else { return }
        if broadcastPublication != nil {
            await endBroadcast(announce: true)
            return
        }
        await toggleScreenShare()
    }

    // MARK: Audio interruptions

    /// LiveKit 2.19 does not react to audio interruptions itself (no observer in the SDK). After a
    /// phone call, Siri or another app's sound (also something you show with sound while sharing
    /// your screen) its engine stayed off, and you heard nobody until you joined again. The engine
    /// is halted for the interruption and released afterwards, the way LiveKit's CallKit flow does
    /// it (AudioManager.setEngineAvailability); coming back to Diddy releases it as well, because
    /// iOS does not always send the end of an interruption.
    private func watchAudioInterruptions() {
        let center = NotificationCenter.default
        center.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] note in self?.audioInterrupted(note) }
            .store(in: &observers)
        center.publisher(for: AVAudioSession.mediaServicesWereResetNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                DiagLog.shared.write("call audio: the system's media services were reset")
                self?.resumeAudioEngine(reason: "media services reset")
            }
            .store(in: &observers)
        center.publisher(for: UIApplication.didBecomeActiveNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.resumeAudioEngine(reason: "back in Diddy") }
            .store(in: &observers)
    }

    private func audioInterrupted(_ note: Notification) {
        guard connected, !closed,
              let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        let manager = LiveKit.AudioManager.shared
        switch type {
        case .began:
            DiagLog.shared.write("call audio: interrupted by the system or another app (engine \(manager.isEngineRunning ? "on" : "off"))")
            do {
                try manager.setEngineAvailability(LiveKit.AudioEngineAvailability.none)
                audioHeldForInterruption = true
            } catch {
                DiagLog.shared.write("call audio: could not halt the engine: \(error.friendlyMessage)")
            }
        case .ended:
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt)
                .map(AVAudioSession.InterruptionOptions.init(rawValue:)) ?? []
            DiagLog.shared.write("call audio: interruption ended (should resume: \(options.contains(.shouldResume)))")
            // Also without "should resume": the call has to come back, not wait for a rejoin.
            resumeAudioEngine(reason: "interruption ended")
        @unknown default:
            break
        }
    }

    /// Something should play or record: the others' sound, your microphone, or app sound you share.
    private var wantsAudioEngine: Bool {
        microphoneOn || sharingAppSound || liveKitRoom.remoteParticipants.values.contains { participant in
            participant.audioTracks.contains { $0.track != nil }
        }
    }

    private func resumeAudioEngine(reason: String) {
        guard connected, !closed else { return }
        let manager = LiveKit.AudioManager.shared
        let running = manager.isEngineRunning
        guard AudioEngineRecovery.shouldRestart(held: audioHeldForInterruption, running: running, wantsAudio: wantsAudioEngine) else { return }
        do {
            // An engine that stopped without telling is halted first, so that releasing it starts it.
            if !audioHeldForInterruption { try manager.setEngineAvailability(LiveKit.AudioEngineAvailability.none) }
            try manager.setEngineAvailability(LiveKit.AudioEngineAvailability.default)
            audioHeldForInterruption = false
            DiagLog.shared.write("call audio: engine released again (\(reason); was \(running ? "on" : "off"))")
        } catch {
            DiagLog.shared.write("call audio: engine could not start with the microphone (\(reason)): \(error.friendlyMessage)")
            // At least the others' sound: the microphone may lack permission now.
            do {
                try manager.setEngineAvailability(LiveKit.AudioEngineAvailability(isInputAvailable: false, isOutputAvailable: true))
                audioHeldForInterruption = false
            } catch {
                DiagLog.shared.write("call audio: engine could not start at all: \(error.friendlyMessage)")
            }
        }
    }

    /// Logs whose media key does not arrive (you neither hear nor see them), and late arrivals.
    private func noteMissingKeys() {
        guard encrypted, connected else { return }
        let remote = Set(liveKitRoom.remoteParticipants.values.compactMap { $0.identity?.stringValue })
        let now = Date().timeIntervalSince1970
        let seen = missingKeys.update(remote: remote, keysFrom: keysFrom, now: now)
        for identity in seen.missing {
            DiagLog.shared.write("call: no media key from \(identity) after \(Int(missingKeys.delay)) s; keys arrived from: \(keysFrom.sorted().joined(separator: ", "))")
        }
        for identity in seen.arrived {
            DiagLog.shared.write("call: media key from \(identity) arrived late")
        }
        scheduleMissingKeyChecks(now: now)
        recoverMissingKeys(newlyMissing: seen.missing, waiting: seen.waiting, now: now)
    }

    /// Looks again once a key has been missing for the watch's delay, also in a quiet call where
    /// nothing else would (the next membership poll is up to 30 s away). One look per identity;
    /// cancelled on hang-up.
    private func scheduleMissingKeyChecks(now: TimeInterval) {
        let pending = missingKeys.pendingChecks(now: now)
        for (identity, check) in missingKeyChecks where pending[identity] == nil {
            check.cancel()
            missingKeyChecks[identity] = nil
        }
        for (identity, due) in pending where missingKeyChecks[identity] == nil {
            let wait = max(0, due - now) + 0.2
            missingKeyChecks[identity] = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
                guard !Task.isCancelled, let self, !self.closed else { return }
                self.missingKeyChecks[identity] = nil
                self.noteMissingKeys()
            }
        }
    }

    /// Element Call cannot be asked for a key (KeyRecovery): our key goes to the device once more,
    /// and a fresh membership makes everyone in the call send theirs again, a few times per call.
    private func recoverMissingKeys(newlyMissing: [String], waiting: [String], now: TimeInterval) {
        let devices = CallKeyLogic.devices(for: newlyMissing, in: Array(callDevices.keys))
        if !devices.isEmpty {
            Task { [weak self] in
                guard let self, !self.closed else { return }
                // Devices it does not reach are kept with this key and sent it again (KeyResendQueue).
                _ = await self.sendKey(self.ownKey, index: self.ownKeyIndex, to: devices)
            }
        }
        guard keyRecovery.shouldAnnounce(waiting: waiting.count, now: now) else { return }
        DiagLog.shared.write("call: asking for media keys again (fresh membership \(keyRecovery.announces)/\(keyRecovery.maxAnnounces)), missing: \(waiting.joined(separator: ", "))")
        // Cancelled on hang-up; the write itself waits in line with every other membership write
        // (MembershipWrites) and is skipped once the call is closed.
        membershipRecovery = Task { [weak self] in
            guard let self, !self.closed, self.connected else { return }
            do {
                // Without created_ts the membership counts from now: Element Call and Diddy treat it
                // as a rejoin and send us their current key (or a new one).
                try await self.sendMembership(fresh: true)
            } catch {
                DiagLog.shared.write("call: fresh membership failed: \(error.friendlyMessage)")
            }
        }
    }

    // MARK: Whole screen through the broadcast extension

    /// "Whole screen": listens for `DiddyBroadcast` and opens the iOS broadcast sheet. Sharing
    /// starts when "Diddy" is picked there and goes on in other apps, on every iOS version.
    func startWholeScreenShare() {
        if mediaHeldForComputer() { return }
        guard connected, !closed, !screenSharing, broadcastReceiver == nil else {
            if broadcastReceiver != nil { BroadcastPicker.present() }
            return
        }
        // One capture path at a time (R3): "Only Diddy" is starting or stopping.
        guard capturePaths.mayStart(.broadcast) else {
            lastError = "Stop sharing Diddy first."
            return
        }
        broadcastConfig = CallPrefs.broadcastConfig
        let receiver = BroadcastReceiver(config: broadcastConfig) { [weak self] receiver, event in
            Task { @MainActor in await self?.broadcastEvent(event, from: receiver) }
        }
        do {
            try receiver.start()
        } catch {
            lastError = "Screen sharing could not start: \(error.friendlyMessage)"
            return
        }
        broadcastReceiver = receiver
        awaitingBroadcast = true
        BroadcastPicker.present()
        // Closing the sheet without starting: stop waiting after a while.
        broadcastTimeout?.cancel()
        broadcastTimeout = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 90_000_000_000)
            guard !Task.isCancelled, let self, self.awaitingBroadcast else { return }
            await self.endBroadcast(announce: false)
        }
    }

    /// Only events of the receiver that is current: a stopped or replaced one must not end or
    /// start the share that runs now.
    private func broadcastEvent(_ event: BroadcastReceiver.Event, from receiver: BroadcastReceiver) async {
        guard receiver === broadcastReceiver, !closed else { return }
        switch event {
        case .connected:
            await publishBroadcast(receiver)
        case .ended:
            await endBroadcast(announce: true)
        }
    }

    /// The share this receiver belongs to still runs (not ended, not replaced, not hung up).
    private func broadcastStillWanted(_ receiver: BroadcastReceiver) -> Bool {
        !closed && broadcastReceiver === receiver
    }

    /// The extension is connected: a screen-share track that is fed with its pictures.
    private func publishBroadcast(_ receiver: BroadcastReceiver) async {
        guard broadcastReceiver === receiver, broadcastPublication == nil, !closed else { return }
        // "Only Diddy" runs: the extension must not add a second share track (R3).
        guard capturePaths.mayStart(.broadcast) else {
            DiagLog.shared.write("call: the broadcast extension connected while Diddy's own share runs, not published")
            await endBroadcast(announce: false)
            return
        }
        broadcastTimeout?.cancel()
        awaitingBroadcast = false
        // From here until the track is unpublished (or never was), this path counts.
        capturePaths.began(.broadcast)
        var published: LiveKit.LocalTrackPublication?
        defer { if published == nil { capturePaths.ended(.broadcast) } }
        let config = broadcastConfig
        // the screen's own size: up to 2560 for the encoder's planning; the pictures keep their size
        let longest = Int32(config.maxPixels > 0 ? config.maxPixels : 2560)
        let track = await LiveKit.LocalVideoTrack.createBufferTrack(
            name: LiveKit.Track.screenShareVideoName,
            source: .screenShareVideo,
            options: LiveKit.BufferCaptureOptions(dimensions: LiveKit.Dimensions(width: longest, height: longest * 9 / 16), fps: config.fps)
        )
        // Ended or hung up while the track was made: publish nothing.
        guard broadcastStillWanted(receiver), broadcastPublication == nil else { return }
        let publication: LiveKit.LocalTrackPublication
        do {
            publication = try await liveKitRoom.localParticipant.publish(
                videoTrack: track,
                options: LiveKit.VideoPublishOptions(
                    screenShareEncoding: LiveKit.VideoEncoding(maxBitrate: config.maxBitrate, maxFps: config.fps),
                    preferredCodec: .h264
                )
            )
        } catch {
            guard broadcastStillWanted(receiver) else { return }
            lastError = "Screen sharing did not start: \(error.friendlyMessage)"
            await endBroadcast(announce: false)
            return
        }
        // Ended or hung up while publishing: endBroadcast found nothing to unpublish, so this
        // does it, or the others keep a frozen tile.
        guard broadcastStillWanted(receiver), broadcastPublication == nil else {
            DiagLog.shared.write("call: the whole-screen share ended while it was published, unpublishing")
            try? await liveKitRoom.localParticipant.unpublish(publication: publication)
            return
        }
        broadcastPublication = publication
        // endBroadcast confirms this path's end once it unpublished the track.
        published = publication
        if let capturer = track.capturer as? LiveKit.BufferCapturer {
            receiver.setSink { buffer in capturer.capture(buffer) }
        }
        screenSharing = true
        Sounds.shared.play(.screenShareStarted)
        DiagLog.shared.write("call: sharing the whole screen through the broadcast extension (\(config.maxPixels == 0 ? "full size" : "\(config.maxPixels) px"), \(config.fps) fps, sound \(config.audio ? "on" : "off"))")
        if config.audio { await startAppSound() }
        // Ended, hung up or replaced while the app sound started: the stats belong to that share.
        guard broadcastStillWanted(receiver), broadcastPublication === publication else { return }
        startBroadcastStats(receiver)
        refreshMembers()
    }

    /// Every 10 s while the whole screen is shared: pictures and sounds from the extension, and
    /// whether Diddy is open. A gap in these lines means iOS paused Diddy in the background (then
    /// the others see a frozen picture); pictures in but not to the call point at the decoding.
    private func startBroadcastStats(_ receiver: BroadcastReceiver) {
        broadcastStats?.cancel()
        broadcastStats = Task { [weak self, weak receiver] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                guard !Task.isCancelled, let self, let receiver else { return }
                let stats = receiver.takeStats()
                let app = UIApplication.shared.applicationState == .active ? "open" : "in the background"
                let engine = LiveKit.AudioManager.shared.isEngineRunning ? "on" : "off"
                DiagLog.shared.write("call: whole screen, last 10 s: \(stats.frames) pictures in, \(stats.delivered) to the call, \(stats.sounds) sound buffers; Diddy \(app), audio engine \(engine)\(self.sharingAppSound ? ", sharing app sound" : "")")
            }
        }
    }

    /// The sound of other apps into the call: through LiveKit's mixer into the microphone track,
    /// which therefore has to run; with your microphone muted only its own channel stays silent.
    ///
    /// Not a track of its own (source `.screenShareAudio`) because LiveKit Swift 2.19 has no way to
    /// make one: `LocalAudioTrack`'s initializer is internal, its only factory `createTrack` fixes
    /// the source to `.microphone`, and every local audio track gets WebRTC's one audio device
    /// module as input (microphone plus this mixer), so a second track would carry the same
    /// sound. There is no buffer-fed audio source like `BufferCapturer` for video, and
    /// LiveKitWebRTC is imported internally only. LiveKit's own broadcast capturer feeds app
    /// sound through `mixer.capture(appAudio:)` too. So receivers hear it as this phone's voice:
    /// no stream volume, no muting by Watch cards, it lights the speaking ring, voice bitrate.
    private func startAppSound() async {
        await audioSwitches.run { [self] in await self.startAppSoundNow() }
    }

    /// The app sound is wanted for this receiver right now: its share runs and the setting is on.
    private func appSoundWanted(_ receiver: BroadcastReceiver) -> Bool {
        broadcastStillWanted(receiver) && broadcastPublication != nil && broadcastConfig.audio
    }

    private func startAppSoundNow() async {
        guard let receiver = broadcastReceiver, appSoundWanted(receiver), !sharingAppSound, !closed else { return }
        if !liveKitRoom.localParticipant.isMicrophoneEnabled() {
            // The track opens for the app sound: muted, the channel is silent before it does.
            applyMicChannel()
            do {
                _ = try await liveKitRoom.localParticipant.setMicrophone(enabled: true)
            } catch {
                // The track stayed off, so the channel may come up again (not while hanging up).
                applyMicChannel()
                lastError = "The sound of other apps needs microphone access for Diddy."
                return
            }
            // The share ended, the setting went off or the call was hung up meanwhile: the track
            // opened for the app sound goes off again.
            guard appSoundWanted(receiver), !closed else {
                if !micWish.wanted { await closeMicrophoneTrackAfterAppSound() } else { applyMicChannel() }
                return
            }
        }
        sharingAppSound = true
        // What is wanted now, read after the await: muted stays silent, on stays up.
        applyMicChannel()
        // RNNoise would cut music down to something like a voice
        NoiseSuppression.setPausedForAppSound(true)
        LiveKit.AudioManager.shared.mixer.appVolume = 1
        receiver.setAudioSink { buffer in LiveKit.AudioManager.shared.mixer.capture(appAudio: buffer) }
    }

    /// The sound of other apps stops going out. Muted, the microphone track goes off before its
    /// channel comes back up; if it does not go off, the channel stays silent (AppSoundEnd).
    /// While hanging up nothing is awaited (the teardown must not wait for a start still running).
    private func stopAppSound(receiver: BroadcastReceiver? = nil) async {
        let target = receiver ?? broadcastReceiver
        if closed {
            stopAppSoundNow(receiver: target)
            return
        }
        await audioSwitches.run { [self] () -> Void in
            guard self.stopAppSoundNow(receiver: target) else { return }
            switch AppSoundEnd.plan(closed: self.closed, microphoneOn: self.micWish.wanted) {
            case .silence:
                // Hanging up: beginClosing silenced the channel and releaseMedia brings it back once
                // LiveKit is left; touching it here could undo that for the next call.
                break
            case .raiseChannel:
                self.applyMicChannel()
            case .trackOffThenRaise:
                await self.closeMicrophoneTrackAfterAppSound()
            }
        }
    }

    /// The part of stopping that awaits nothing; false when no app sound was shared.
    @discardableResult
    private func stopAppSoundNow(receiver: BroadcastReceiver?) -> Bool {
        guard sharingAppSound else { return false }
        receiver?.setAudioSink(nil)
        sharingAppSound = false
        NoiseSuppression.setPausedForAppSound(false)
        return true
    }

    /// Muted, the microphone track ran only for the app sound: off with it, then the channel up.
    private func closeMicrophoneTrackAfterAppSound() async {
        // Hanging up: the teardown owns the channel (see `.silence`).
        guard !closed else { return }
        LiveKit.AudioManager.shared.mixer.micVolume = 0
        do {
            _ = try await liveKitRoom.localParticipant.setMicrophone(enabled: false)
            microphoneOn = false
        } catch {
            DiagLog.shared.write("call: microphone track not switched off after the app sound: \(error.friendlyMessage)")
        }
        // The wish now: still muted keeps it silent (also over a track that did not go off); an
        // unmute meanwhile is in line after this step and opens the track again.
        applyMicChannel()
    }

    /// Ends the whole-screen share: from the sharing menu, from the extension (Control Center's
    /// stop), or because the call ends. The extension sees the connection close and stops too.
    private func endBroadcast(announce: Bool) async {
        broadcastTimeout?.cancel()
        broadcastTimeout = nil
        broadcastStats?.cancel()
        broadcastStats = nil
        awaitingBroadcast = false
        // Receiver and publication are taken at once: events of this receiver and a publish that
        // is still running see that the share is over (broadcastStillWanted).
        let receiver = broadcastReceiver
        broadcastReceiver = nil
        let publication = broadcastPublication
        broadcastPublication = nil
        receiver?.stop()
        await stopAppSound(receiver: receiver)
        guard let publication else { return }
        try? await liveKitRoom.localParticipant.unpublish(publication: publication)
        // Unpublished: this path is over. The shield stays while another path still runs.
        capturePaths.ended(.broadcast)
        guard !closed else { return }
        // "Only Diddy" may run (it never should alongside, but its state is LiveKit's): not false.
        screenSharing = liveKitRoom.localParticipant.isScreenShareEnabled()
        if announce { Sounds.shared.play(.screenShareStopped) }
        refreshMembers()
    }

    // MARK: Camera and microphone of your computer

    /// Joined as the computer's camera/microphone/screen: says so in LiveKit (for Diddy clients),
    /// starts what was chosen and keeps the computer told what is sent.
    /// False when nothing may start (the computer called it off or stopped waiting): the call leaves.
    func startCompanion() async -> Bool {
        guard let companion else { return true }
        DiagLog.shared.write("companion: joined for device \(companion.deviceId)")
        _ = try? await liveKitRoom.localParticipant.set(attributes: [CompanionProtocol.attribute: companion.deviceId])
        // Right before camera, microphone and screen: the computer may have stopped waiting or
        // called it off. A computer that confirms joins has to say so first (R4).
        if companion.confirmsJoin {
            guard await awaitCompanionConfirmation(companion) else { return false }
        } else {
            guard !closed, companion.mayStartMedia else {
                DiagLog.shared.write("companion: the computer stopped waiting, nothing started")
                return false
            }
        }
        guard !closed else { return true }
        companionMediaStarted = true
        // What the computer asked for, with its latest switches made while it had not confirmed.
        let wish = companionControlWish
        companionControlWish = CompanionProtocol.ControlWish()
        let media = wish.applied(to: companion.media)
        let microphone = media.microphone
        // The camera's target is set before the first await (Q3): a switch of the computer that
        // arrives during the start below is newer and wins.
        cameraWanted = media.camera
        if companion.confirmsJoin, microphone, deafened {
            // Deafened on this phone during the wait: the microphone stays closed (Q9); undeafen
            // opens it, as the computer asked for it.
            mutedBeforeDeafen = false
        } else if companion.confirmsJoin, CompanionProtocol.microphoneAtStart(requested: microphone, deafened: deafened) {
            micWish.set(true)
            await startMicrophone(allowed: await AVCaptureDevice.requestAccess(for: .audio))
        } else if !companion.confirmsJoin, let wanted = wish.microphone, wanted != micWish.wanted {
            // an older computer: the microphone started with the join; follow its later switch
            try? await switchMicrophone(wanted)
        }
        await cameraSwitches.run { [self] in await self.followCameraWish() }
        if companion.media.screen, !screenSharing {
            if Self.sharesWholeScreen || !BroadcastPicker.isAvailable {
                await toggleScreenShare()
            } else {
                startWholeScreenShare()
            }
        }
        applyPlaybackVolumes()
        guard !closed else { return true }
        // Watching the computer starts before anything is sent to the homeserver (which may hang);
        // the first "joined" goes out with the heartbeat at once.
        watchCompanion()
        $microphoneOn.combineLatest($cameraOn, $screenSharing)
            .dropFirst()
            .removeDuplicates { $0 == $1 }
            .debounce(for: .milliseconds(300), scheduler: DispatchQueue.main)
            .sink { [weak self] _ in Task { await self?.sendCompanionState(joined: true) } }
            .store(in: &observers)
        // Leaving the app on the phone: iOS pauses the camera, the microphone goes on.
        appInBackground = UIApplication.shared.applicationState == .background
        NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)
            .merge(with: NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification))
            .sink { [weak self] note in
                let background = note.name == UIApplication.didEnterBackgroundNotification
                Task { @MainActor in
                    guard let self, !self.closed else { return }
                    self.appInBackground = background
                    DiagLog.shared.write(background ? "companion: app in the background" : "companion: app in front again")
                    await self.sendCompanionState(joined: true)
                }
            }
            .store(in: &observers)
        return true
    }

    /// Joined for a computer that confirms joins: tells it "joined, waiting" (again every 3 s, a
    /// message may get lost) until it answers `confirmed`, calls it off (`end`), or the wait runs
    /// out (CompanionProtocol.joinGate). Nothing is sent to the call meanwhile.
    private func awaitCompanionConfirmation(_ companion: Companion) async -> Bool {
        // Monotonic, also across sleep (Q8): a confirmation counts by when it arrived.
        let joinedAt = CompanionProtocol.monotonicSeconds
        var lastAsked = -Double.infinity
        while !closed {
            let now = CompanionProtocol.monotonicSeconds
            let service = CompanionService.shared
            switch CompanionProtocol.joinGate(confirmsJoin: true, confirmedAt: service.confirmedAt(companion.requestId),
                                              cancelled: service.isCancelled(companion.requestId),
                                              deadline: companion.deadline, wallNow: Date().timeIntervalSince1970,
                                              joinedAt: joinedAt, now: now) {
            case .start:
                DiagLog.shared.write("companion: the computer confirmed the join")
                return true
            case .leave:
                DiagLog.shared.write("companion: the computer did not confirm the join (called off or no answer)")
                return false
            case .wait:
                if now - lastAsked >= CompanionProtocol.confirmResendSeconds {
                    lastAsked = now
                    // apart from this loop: a send that hangs must not hold up the gate
                    Task { await self.sendCompanionState(joined: true, awaitingConfirm: true) }
                }
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
        }
        return false
    }

    /// Every 5 s: is the computer still in the call? Its LiveKit participant ("@you:server:DEVICE")
    /// decides once found; until then (an identity this phone cannot map) its call membership.
    /// Not there within a minute, or gone for 10 s after it was there, this phone leaves, so it
    /// never keeps sending on its own. LiveKit's "participant left" is checked at once
    /// (`companionParticipantLeft`). Every 20 s the computer hears that this phone is still there.
    private func watchCompanion() {
        companionWatch?.cancel()
        companionHeartbeat?.cancel()
        computerWatch = CompanionProtocol.ComputerWatch(startedAt: Date().timeIntervalSince1970)
        computerSeenInLiveKit = false
        companionWatch = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                guard let self, !Task.isCancelled, !self.closed, self.companion != nil else { return }
                if await self.checkCompanionComputer() { return }
            }
        }
        // Its own task: a send that hangs on the homeserver must not hold up the look above.
        companionHeartbeat = Task { [weak self] in
            while !Task.isCancelled {
                if let session = self, !session.closed, session.companion != nil {
                    await session.sendCompanionState(joined: true)
                } else {
                    return
                }
                try? await Task.sleep(nanoseconds: CompanionProtocol.heartbeatSeconds * 1_000_000_000)
            }
        }
    }

    /// One look for the computer; true when this phone leaves because it is not there.
    @discardableResult
    private func checkCompanionComputer() async -> Bool {
        guard let companion, !closed, computerWatch != nil else { return false }
        let computer = companion.deviceId
        let inLiveKit = liveKitRoom.remoteParticipants.values.contains { participant in
            guard let identity = participant.identity?.stringValue else { return false }
            return CompanionProtocol.isComputer(identity: identity, ownUserId: ownUserId, deviceId: computer)
        }
        if inLiveKit { computerSeenInLiveKit = true }
        var inMemberships: Bool?
        if !inLiveKit, !computerSeenInLiveKit { inMemberships = await computerHasMembership(computer) }
        // the call may have ended meanwhile, or another look already decided
        guard !closed, self.companion?.deviceId == computer, var watch = computerWatch else { return false }
        // while this phone itself reconnects, LiveKit's list says nothing about the computer
        let present = liveKitRoom.connectionState == .connected
            ? CompanionProtocol.computerPresent(inLiveKit: inLiveKit, inMemberships: inMemberships,
                                                seenInLiveKit: computerSeenInLiveKit)
            : nil
        let gone = watch.observe(present: present, at: Date().timeIntervalSince1970)
        computerWatch = gone ? nil : watch
        guard gone else { return false }
        DiagLog.shared.write(watch.seen ? "companion: the computer left the call, leaving too"
                                        : "companion: the computer never showed up in the call, leaving")
        companionWatch?.cancel()
        companionHeartbeat?.cancel()
        onCompanionComputerGone?()
        return true
    }

    /// The computer's Matrix call membership is live; nil when the memberships cannot be read.
    private func computerHasMembership(_ deviceId: String) async -> Bool? {
        guard let events = try? await matrixRoom.stateEvents(eventType: .callMember) else { return nil }
        let now = UInt64(Date().timeIntervalSince1970 * 1000)
        let devices = CallKeyLogic.members(events.map {
            CallMemberEvent(sender: $0.sender, stateKey: $0.stateKey, contentJson: $0.contentJson, timestamp: $0.timestamp)
        }, now: now)
        return devices[CallDevice(userId: ownUserId, deviceId: deviceId)] != nil
    }

    /// LiveKit says someone left. When it is the computer (or the computer cannot be told apart
    /// in LiveKit), look at once and again after the grace instead of waiting for the next round.
    private func companionParticipantLeft(_ identity: String?) {
        guard let companion, !closed, computerWatch != nil else { return }
        let isComputer = identity.map {
            CompanionProtocol.isComputer(identity: $0, ownUserId: ownUserId, deviceId: companion.deviceId)
        } ?? false
        guard isComputer || !computerSeenInLiveKit else { return }
        if isComputer { DiagLog.shared.write("companion: the computer left LiveKit") }
        Task { [weak self] in
            guard let self else { return }
            let left = await self.checkCompanionComputer()
            guard !left else { return }
            try? await Task.sleep(nanoseconds: UInt64((CompanionProtocol.ComputerWatch.graceSeconds + 0.5) * 1_000_000_000))
            guard !self.closed else { return }
            await self.checkCompanionComputer()
        }
    }

    /// The computer switched the microphone or camera (its buttons work the phone now).
    func applyCompanionControl(_ control: CompanionProtocol.Control) async {
        // Before the media started (the computer has not confirmed yet), nothing runs that its
        // buttons could switch: the latest wish is kept and applied at the start (Q3).
        guard companionMediaStarted else {
            companionControlWish.take(control)
            return
        }
        // Absolute, never toggled (Q3): each switch sets what the computer shows.
        if let wanted = control.microphone { await setMicrophone(wanted) }
        if let wanted = control.camera { await setCamera(wanted) }
    }

    private func sendCompanionState(joined: Bool, awaitingConfirm: Bool = false) async {
        guard let companion else { return }
        let media = CompanionProtocol.Media(camera: cameraOn, microphone: microphoneOn, screen: screenSharing)
        let content = CompanionProtocol.state(requestId: companion.requestId, deviceId: ownDeviceId,
                                              joined: joined && !closed, media: media, background: appInBackground,
                                              awaitingConfirm: awaitingConfirm && joined && !closed)
        do {
            _ = try await account.client.sendEncryptedToDeviceMessage(
                eventType: CompanionProtocol.stateType,
                recipients: [ownUserId: [companion.deviceId]],
                content: content
            )
        } catch {
            DiagLog.shared.write("companion: state not sent: \(error.friendlyMessage)")
        }
    }

    // MARK: Turning the camera

    /// Front to back camera and back again, also while the camera runs.
    func flipCamera() async {
        let devices = (try? await CameraCapturer.captureDevices()) ?? []
        let current = devices.first { $0.uniqueID == activeCameraId }
        let wanted: AVCaptureDevice.Position = current?.position == .front ? .back : .front
        let candidates = devices.filter { $0.position == wanted }
        guard let target = candidates.first(where: { $0.deviceType == .builtInWideAngleCamera }) ?? candidates.first else {
            lastError = "This device has no other camera."
            return
        }
        await selectCamera(target.uniqueID)
    }

    /// "Share system sound" of the sharing menu; takes effect at once while sharing.
    func setShareSystemSound(_ on: Bool) async {
        extras.setShareSystemSound(on)
        await applyShareSystemSound()
        guard broadcastPublication != nil else { return }
        broadcastConfig.audio = on
        broadcastReceiver?.update(config: broadcastConfig)
        if on { await startAppSound() } else { await stopAppSound() }
    }

    /// Mutes or unmutes the sound of your share to match the setting (the share itself goes on).
    private func applyShareSystemSound() async {
        let publication = liveKitRoom.localParticipant.trackPublications.values
            .first { $0.source == .screenShareAudio } as? LiveKit.LocalTrackPublication
        guard let publication else { return }
        do {
            if extras.shareSystemSound { try await publication.unmute() } else { try await publication.mute() }
        } catch { DiagLog.shared.write("call: share sound: \(error.friendlyMessage)") }
    }

    // MARK: Reactions

    /// An emoji over your tile for everybody in the call: the event Element Call sends too.
    func sendReaction(_ option: CallReactions.Option) async {
        guard connected, !closed, let membershipEventId,
              let json = CallReactions.content(for: option, membershipEventId: membershipEventId) else { return }
        extras.receiveReaction(from: ownUserId, emoji: option.emoji)
        do {
            _ = try await matrixRoom.sendRaw(eventType: CallReactions.eventType, content: json, requestConfigOverride: nil)
        } catch { lastError = "The reaction could not be sent: \(error.friendlyMessage)" }
    }

    private func receiveReaction(_ event: RoomMessageLikeEvent) {
        guard !closed, event.sender != ownUserId,
              members.contains(where: { $0.userId == event.sender }),
              let reaction = CallReactions.parse(sender: event.sender, contentJson: event.contentJson, ts: Double(event.timestamp))
        else { return }
        extras.receiveReaction(from: reaction.sender, emoji: reaction.emoji)
    }

    private func applyDeafen() { applyPlaybackVolumes() }

    // MARK: MatrixRTC

    /// Element Call's "oldest_membership" focus selection: everybody uses the LiveKit service of
    /// whoever has been in the call longest. Without anyone in the call, our homeserver's own
    /// MatrixRTC transport (MSC4143) is used.
    private func chooseTransport() async throws -> (serviceUrl: String, alias: String) {
        state = "Finding voice server…"
        let now = UInt64(Date().timeIntervalSince1970 * 1000)
        var oldest: (created: UInt64, url: String, alias: String)?
        for event in (try? await matrixRoom.stateEvents(eventType: .callMember)) ?? [] {
            guard let data = event.contentJson.data(using: .utf8),
                  let content = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  content["application"] as? String == "m.call",
                  let foci = content["foci_preferred"] as? [[String: Any]],
                  let focus = foci.first(where: { $0["type"] as? String == "livekit" }),
                  let url = focus["livekit_service_url"] as? String
            else { continue }
            // Failable reads and an addition that cannot overflow: a huge value is not a crash (Q1).
            let created = CallKeyLogic.number(content["created_ts"]) ?? event.timestamp ?? now
            let expires = CallKeyLogic.number(content["expires"]) ?? Self.membershipExpiryMs
            let (end, overflow) = created.addingReportingOverflow(expires)
            if !overflow, end < now { continue }
            if event.stateKey == stateKey { continue }
            if oldest == nil || created < oldest!.created {
                oldest = (created, url, focus["livekit_alias"] as? String ?? roomId)
            }
        }
        if let oldest { return (oldest.url, oldest.alias) }

        let transports = try await account.client.discoverRtcTransports() ?? []
        for transport in transports {
            if case .liveKit(let serviceUrl) = transport { return (serviceUrl, roomId) }
        }
        throw DiddyError(L("ios.errorsExtra.yourHomeserverDoesNotOfferAMatrixrtcVoiceServerMsc4143RtcFoc"))
    }

    /// Without microphone access you still join and listen, as on Discord.
    /// The join's microphone start goes through the same wish and queue as every switch (R1): a
    /// mute or deafen tapped while the call connects wins.
    private func startMicrophone(allowed: Bool) async {
        guard !closed else { return }
        guard allowed else {
            micWish.set(false)
            microphoneOn = false
            applyMicChannel()
            lastError = "Microphone access is off. You can listen, and turn it on under Settings > Diddy."
            return
        }
        let token = micWish.generation
        do {
            try await confirmMicrophone(token)
        } catch {
            guard !closed else { return }
            // Nothing newer wished: the microphone counts as off (it was never on).
            if micWish.generation == token {
                micWish.set(false)
                microphoneOn = false
                applyMicChannel()
            }
            lastError = "The microphone could not be started: \(error.friendlyMessage)"
        }
    }

    private struct SFUConfig: Decodable { let url: String; let jwt: String }

    /// The JWT service's legacy endpoint (what Element Call uses for its own connection in the
    /// default mode): our LiveKit identity becomes "@user:server:DEVICE".
    private func requestSFUConfig(serviceUrl: String, token: OpenIdToken) async throws -> SFUConfig {
        let body: [String: Any] = [
            "room": roomId,
            "openid_token": [
                "access_token": token.accessToken,
                "token_type": token.tokenType,
                "matrix_server_name": token.matrixServerName,
                "expires_in": token.expiresInSeconds,
            ],
            "device_id": ownDeviceId,
        ]
        let base = serviceUrl.hasSuffix("/") ? String(serviceUrl.dropLast()) : serviceUrl
        guard let url = URL(string: base + "/sfu/get") else { throw DiddyError("Invalid voice server URL.") }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let text = String(data: data, encoding: .utf8) ?? ""
            throw DiddyError("The voice server refused access (\((response as? HTTPURLResponse)?.statusCode ?? 0)). \(text.prefix(200))")
        }
        return try JSONDecoder().decode(SFUConfig.self, from: data)
    }

    /// Writes our membership, in line with every other membership write of this device in this
    /// room (MembershipWrites): an older write can never land after a newer one or after the
    /// empty membership of hanging up. Nothing is written once the call is closed.
    /// - Parameter fresh: without `created_ts` (key recovery): the others treat it as a rejoin.
    private func sendMembership(fresh: Bool = false) async throws {
        let result: Result<Void, Error> = await membershipWrites.run { [self] () -> Result<Void, Error> in
            do {
                try await self.writeMembership(fresh: fresh)
                return .success(())
            } catch {
                return .failure(error)
            }
        }
        try result.get()
    }

    private func writeMembership(fresh: Bool) async throws {
        guard let transport else { return }
        // Hung up already: write nothing (a refresh or recovery that was due, a connect that missed it).
        try ensureOpen()
        let now = UInt64(Date().timeIntervalSince1970 * 1000)
        let previous = fresh ? nil : membershipCreatedTs
        let created = previous ?? now
        var content: [String: Any] = [
            "application": "m.call",
            "call_id": "",
            "scope": "m.room",
            "device_id": ownDeviceId,
            "membershipID": ownIdentity,
            "expires": (now - created) + Self.membershipExpiryMs,
            "focus_active": ["type": "livekit", "focus_selection": "oldest_membership"],
            "foci_preferred": [[
                "type": "livekit",
                "livekit_service_url": transport.serviceUrl,
                "livekit_alias": transport.alias,
            ]],
        ]
        if previous != nil { content["created_ts"] = created }
        let json = String(data: try JSONSerialization.data(withJSONObject: content), encoding: .utf8) ?? "{}"
        // From here on the write may arrive, even if it fails: hanging up takes it back, after it.
        membershipRetraction.willWrite()
        let eventId = try await matrixRoom.sendStateEventRaw(eventType: Self.memberEventType, stateKey: stateKey, content: json,
                                                             requestConfigOverride: Self.membershipRequestConfig)
        membershipEventId = eventId
        membershipCreatedTs = created
        // Hung up during the write: the empty membership of disconnect() comes after it in line.
        try ensureOpen()
    }

    // MARK: Ringing others

    /// Starting a call tells the room, as Diddy desktop does: a direct message rings, a text channel
    /// gets a quiet notification. Voice channels stay silent, being in one is the whole point.
    func notifyRoom() async {
        guard !leaving, !closed, let membershipEventId, !account.isVoiceChannel(roomId), !someoneElseIsHere,
              let summary = account.summary(for: roomId) else { return }
        let content: [String: Any] = [
            "m.mentions": ["user_ids": [String](), "room": true],
            "notification_type": summary.isDirect ? "ring" : "notification",
            "m.relates_to": ["event_id": membershipEventId, "rel_type": "m.reference"],
            "sender_ts": UInt64(Date().timeIntervalSince1970 * 1000),
            "lifetime": Self.ringLifetimeMs,
            "m.call.intent": "audio",
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: content),
              let eventId = try? await matrixRoom.sendRaw(
                eventType: Self.notificationEventType,
                content: String(decoding: data, as: UTF8.self),
                requestConfigOverride: nil
              ),
              summary.isDirect, !leaving else { return }

        outgoing = .ringing
        Sounds.shared.startRingback()
        // Reaches the other person while their Diddy is closed, if they set up call alerts.
        Task { [account, roomId] in await CallPush.shared.notify(account: account, roomId: roomId) }
        let ownUserId = ownUserId
        declineHandle = try? matrixRoom.subscribeToCallDeclineEvents(
            rtcNotificationEventId: eventId,
            listener: CallDeclineUpdates { [weak self] userId in
                guard userId != ownUserId else { return }
                Task { @MainActor in
                    guard let self, self.outgoing != .none else { return }
                    self.stopOutgoingRing()
                    self.onDeclined?(userId)
                }
            }
        )
        ringTimeout = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.ringLifetimeMs * 1_000_000)
            guard !Task.isCancelled, let self, self.outgoing == .ringing else { return }
            self.stopOutgoingRing()
            self.outgoing = .noAnswer
            Sounds.shared.play(.noAnswer)
        }
    }

    private var someoneElseIsHere: Bool {
        !liveKitRoom.remoteParticipants.isEmpty
            || (account.summary(for: roomId)?.callParticipants.contains { $0 != ownUserId } ?? false)
    }

    private func stopOutgoingRing() {
        ringTimeout?.cancel()
        declineHandle?.cancel()
        declineHandle = nil
        if outgoing == .ringing { Sounds.shared.stopLoop() }
        outgoing = .none
    }

    private func scheduleMembershipRefresh() {
        membershipRefresh?.cancel()
        membershipRefresh = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3 * 60 * 60 * 1_000_000_000)
                guard !Task.isCancelled else { return }
                try? await self?.sendMembership()
            }
        }
    }

    // MARK: Media keys

    /// Fails instead of returning a predictable (all-zero) key when the system RNG reports an error.
    private static func randomKey() throws -> Data {
        var bytes = [UInt8](repeating: 0, count: 16)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard status == errSecSuccess else {
            throw DiddyError("Could not create the call encryption key (OSStatus \(status)).")
        }
        return Data(bytes)
    }

    /// LiveKit identities of legacy members are "@user:server:DEVICE"; device ids have no colon.
    static func split(identity: String) -> (userId: String, deviceId: String)? {
        guard let index = identity.lastIndex(of: ":"), identity.hasPrefix("@") else { return nil }
        let userId = String(identity[..<index])
        let deviceId = String(identity[identity.index(after: index)...])
        guard userId.contains(":"), !deviceId.isEmpty else { return nil }
        return (userId, deviceId)
    }

    /// The devices in the call except ours, from the LiveKit identities ("@user:server:DEVICE").
    private func watchDevices() -> [WatchDevice] {
        var devices: [WatchDevice] = []
        for participant in liveKitRoom.remoteParticipants.values {
            guard let identity = participant.identity?.stringValue, let parts = Self.split(identity: identity) else { continue }
            devices.append(WatchDevice(userId: parts.userId, deviceId: parts.deviceId))
        }
        return devices
    }

    private var localKeyIdentity: String { liveKitRoom.localParticipant.identity?.stringValue ?? ownIdentity }

    /// What the call header shows: encrypted or not, and whose keys are still missing.
    var encryption: CallKeyLogic.Encryption {
        let remote = liveKitRoom.remoteParticipants.values.compactMap { $0.identity?.stringValue }
        return CallKeyLogic.encryption(roomEncrypted: encrypted, remote: remote, keysFrom: keysFrom)
    }

    /// Follows the call memberships of the room: every room update (a `call.member` event is one),
    /// every LiveKit join and leave, and every 30 s for memberships that simply expire.
    private func watchCallDevices() {
        guard !closed, roomInfoHandle == nil else { return }
        roomInfoHandle = matrixRoom.subscribeToRoomInfoUpdates(listener: RoomInfoUpdates { [weak self] _ in
            Task { @MainActor in self?.scheduleMembershipCheck() }
        })
        membershipWatch = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                guard !Task.isCancelled, let self, !self.closed else { return }
                await self.refreshCallDevices()
            }
        }
    }

    /// Room updates come in bursts; one read of the memberships after they settle.
    private func scheduleMembershipCheck(afterMs delay: UInt64 = 300) {
        guard encrypted, !closed else { return }
        membershipCheck?.cancel()
        membershipCheck = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay * 1_000_000)
            guard !Task.isCancelled else { return }
            await self?.refreshCallDevices()
        }
    }

    /// Reads the live call memberships of the room and hands out keys to match.
    private func refreshCallDevices() async {
        guard encrypted, !closed else { return }
        let events: [RoomStateEvent]
        do {
            events = try await matrixRoom.stateEvents(eventType: .callMember)
        } catch {
            // unknown is not "everyone left": keep what we know
            DiagLog.shared.write("call: memberships not readable: \(error.friendlyMessage)")
            applyReceivedKeys()
            return
        }
        guard !closed else { return }
        let now = UInt64(Date().timeIntervalSince1970 * 1000)
        var devices = CallKeyLogic.members(events.map {
            CallMemberEvent(sender: $0.sender, stateKey: $0.stateKey, contentJson: $0.contentJson, timestamp: $0.timestamp)
        }, now: now)
        devices[ownDevice] = nil
        // Keys of a membership a device has left (or left and joined again) no longer count.
        receivedKeys.observe(members: devices)
        // Members of the newer kind (hashed LiveKit identity) are known from their key only.
        let liveKit = remoteIdentities
        for device in receivedKeys.hashedDevices(liveKit: liveKit) where devices[device] == nil {
            devices[device] = 0
        }
        devices[ownDevice] = nil
        callDevices = devices
        applyReceivedKeys()
        noteRotationNeed()
        ensureKeyDistribution()
        noteMissingKeys()
    }

    private var remoteIdentities: Set<String> {
        Set(liveKitRoom.remoteParticipants.values.compactMap { $0.identity?.stringValue })
    }

    /// Sets every received key for the identities it belongs to now (CallKeyLogic.keyIdentities).
    private func applyReceivedKeys() {
        let installs = receivedKeys.installs(legacyMembers: Set(callDevices.keys), liveKit: remoteIdentities)
        for install in installs {
            keyProvider.setKey(keyData: install.key, participantId: install.identity, index: install.index)
        }
        // Exactly the identities with a key of their current membership: an old key of a device
        // that joined again must not hide that its new one is missing. LiveKit's decryption state
        // corrects it both ways (KeyDecryption): a track it cannot decrypt means the key is missing.
        keyDecryption.retain(remoteIdentities)
        let from = keyDecryption.usable(keysFrom: receivedKeys.keysFrom)
        if from != keysFrom { keysFrom = from }
    }

    /// Element Call's key rollout (matrix-js-sdk RTCEncryptionManager): when a device that had our
    /// key left, a new key goes to everyone still here and is used after a short delay; devices
    /// that joined get the current key. One rollout at a time, calls meanwhile make one more round.
    private func ensureKeyDistribution() {
        guard encrypted, !closed, !ownKey.isEmpty else { return }
        guard keyRollout == nil else {
            keyRolloutAgain = true
            return
        }
        keyRollout = Task { [weak self] in
            await self?.rolloutKey()
            guard let self else { return }
            self.keyRollout = nil
            if self.keyRolloutAgain, !self.closed {
                self.keyRolloutAgain = false
                self.ensureKeyDistribution()
            }
        }
    }

    private func rolloutKey() async {
        let members = callDevices
        guard CallKeyLogic.needsNewKey(sharedWith: keySharedWith, members: members) else {
            // The device came back with the same membership before a new key was in use: the
            // current key is fine again, also in a slot a pause had blinded.
            if rotation.isNeeded { endRotation(activated: false) }
            let waiting = CallKeyLogic.waitingForKey(sharedWith: keySharedWith, members: members)
            guard !waiting.isEmpty else { return }
            let sent = await sendKey(ownKey, index: ownKeyIndex, to: waiting)
            for device in sent.served { keySharedWith[device] = members[device] }
            return
        }
        if rotation.needed(now: Self.nowMs) { watchRotation() }
        let prepared: (pending: KeyRotation.Pending, replaced: Bool)
        do {
            prepared = try rotation.prepare(members: members, senderFollowsKeyIndex: Self.senderFollowsKeyIndex,
                                            newKey: Self.randomKey)
        } catch {
            lastError = error.friendlyMessage
            return
        }
        let pending = prepared.pending
        let targets = rotation.unserved(members)
        if prepared.replaced {
            DiagLog.shared.write("call: a device that may hold the pending key left, new media key (index \(pending.index))")
        } else if pending.sentTo.isEmpty {
            DiagLog.shared.write("call: a device left the call, new media key (index \(pending.index)) for \(members.count) device(s)")
        }
        // The same bytes and slot on every retry (KeyRotation): only to who does not surely have it.
        let sent = await sendKey(pending.key, index: pending.index, to: targets)
        guard !closed, rotation.pending?.key == pending.key else { return }
        rotation.sent(key: pending.key, tried: sent.served.union(sent.failed), served: sent.served, members: members)
        // Reached nobody: the old key stays (paused after the deadline), the retry sends it again.
        guard rotation.canActivate(members: callDevices) else { return }
        let delay = CallKeyLogic.useDelayMs(senderFollowsKeyIndex: Self.senderFollowsKeyIndex)
        if delay > 0 { try? await Task.sleep(nanoseconds: delay * 1_000_000) }
        guard !closed, let current = rotation.pending, current.key == pending.key else { return }
        // Right before use, against the memberships as they are now, not as they were when it was
        // sent (Q5): a recipient that left meanwhile may hold it; the next round makes a new one.
        guard rotation.stillValid(members: callDevices) else {
            DiagLog.shared.write("call: a device left while the new media key was rolled out, making another")
            keyRolloutAgain = true
            return
        }
        // Who it did not reach gets it again soon (KeyResendQueue), not marked as served.
        keySharedWith = callDevices.filter { current.served.contains($0.key) }
        ownKey = current.key
        ownKeyIndex = current.index
        keyProvider.setKey(keyData: current.key, participantId: localKeyIdentity, index: current.index)
        // LiveKit 2.19: in per-participant mode setKey does not move the sender to the new slot.
        // Moving it also ends a pause (the blinded slot is left behind).
        if Self.senderFollowsKeyIndex { keyProvider.setCurrentKeyIndex(current.index) }
        endRotation(activated: true)
    }

    private static var nowMs: UInt64 { UInt64(Date().timeIntervalSince1970 * 1000) }

    /// A device with our key left: the deadline counts from when that is seen (Q5), also while a
    /// key send of the rollout still hangs and the rollout itself only runs after it.
    private func noteRotationNeed() {
        guard encrypted, !closed, !ownKey.isEmpty,
              CallKeyLogic.needsNewKey(sharedWith: keySharedWith, members: callDevices) else { return }
        if rotation.needed(now: Self.nowMs) { watchRotation() }
    }

    /// The deadline of a rotation, apart from the Matrix send (which may hang): past it, sending
    /// pauses until the new key is in use.
    private func watchRotation() {
        rotationWatch?.cancel()
        rotationWatch = Task { [weak self] in
            try? await Task.sleep(nanoseconds: KeyRotation.pauseAfterMs * 1_000_000)
            guard !Task.isCancelled, let self, !self.closed, self.rotation.shouldPause(now: Self.nowMs) else { return }
            self.pauseSending()
        }
    }

    /// Our active slot gets a random key nobody has, so nobody can decrypt what we send (the
    /// departed device included). Microphone, camera and screen stay as they are.
    private func pauseSending() {
        guard !sendingPaused, !closed else { return }
        let blind: Data
        do {
            blind = try Self.randomKey()
        } catch {
            // Without a random key the departed device keeps listening: end the call instead.
            DiagLog.shared.write("call: could not pause sending: \(error.friendlyMessage)")
            lastError = "Call ended because its encryption key could not be changed."
            onDropped?()
            return
        }
        keyProvider.setKey(keyData: blind, participantId: localKeyIdentity, index: ownKeyIndex)
        sendingPaused = true
        DiagLog.shared.write("call: new media key not in use after \(KeyRotation.pauseAfterMs / 1000) s, sending paused")
        lastError = "Others cannot hear or see you until the call's new encryption key is delivered. Retrying…"
        ensureKeyDistribution()
    }

    /// The rotation is over: its key is in use (`activated`), or it is no longer needed. A pause
    /// ends; without a new key the real one goes back into its slot.
    private func endRotation(activated: Bool) {
        if activated { rotation.activated() } else { rotation.dropped() }
        rotationWatch?.cancel()
        rotationWatch = nil
        guard sendingPaused else { return }
        if !activated {
            keyProvider.setKey(keyData: ownKey, participantId: localKeyIdentity, index: ownKeyIndex)
        }
        sendingPaused = false
        DiagLog.shared.write(activated ? "call: new media key in use, sending resumed" : "call: the device came back, sending resumed")
        lastError = nil
    }

    /// Our media key to `devices` (Element Call's `io.element.call.encryption_keys`). Returns who
    /// got it and who did not; the latter are kept with this key and slot and sent it again soon.
    private func sendKey(_ key: Data, index: Int32, to devices: [CallDevice]) async -> (served: Set<CallDevice>, failed: Set<CallDevice>) {
        let targets = Set(devices).subtracting([ownDevice])
        let recipients = CallKeyLogic.recipients(Array(targets), excluding: ownDevice)
        guard !recipients.isEmpty else { return ([], []) }
        let content: [String: Any] = [
            "keys": ["index": index, "key": key.base64EncodedString()],
            "room_id": roomId,
            "member": ["claimed_device_id": ownDeviceId, "id": ownIdentity],
            "session": ["call_id": "", "application": "m.call", "scope": "m.room"],
            "sent_ts": UInt64(Date().timeIntervalSince1970 * 1000),
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: content),
              let json = String(data: data, encoding: .utf8) else { return ([], targets) }
        var failed: Set<CallDevice>
        do {
            let outcome = try await account.client.sendEncryptedToDeviceMessage(eventType: Self.keysEventType, recipients: recipients, content: json)
            // No error, but the SDK may still list devices it could not send to (unknown to it,
            // encryption failed): those do not have the key.
            failed = CallKeyLogic.failedDevices(outcome.failures).intersection(targets)
            if !failed.isEmpty {
                DiagLog.shared.write("call: media key (index \(index)) did not reach \(failed.map(\.identity).sorted().joined(separator: ", "))")
            }
        } catch {
            lastError = "Could not share the call key: \(error.friendlyMessage)"
            failed = targets
        }
        let served = targets.subtracting(failed)
        keyResendQueue.served(served, key: key)
        if failed.isEmpty {
            keySendFailures = 0
        } else {
            keyResendQueue.failed(failed, key: key, index: index)
            retryKeyDistribution()
        }
        return (served, failed)
    }

    /// A key that did not go out is tried again soon (5, 10, 20, then every 30 s), not only at
    /// the next membership change.
    private func retryKeyDistribution() {
        keySendFailures += 1
        // While a rotation is due, every 5 s at most (KeyRotation.retryMs).
        let delay = rotation.resendDelayMs(failures: keySendFailures)
        DiagLog.shared.write("call: media key not sent (\(keySendFailures)x), retrying in \(delay / 1000) s")
        keyResend?.cancel()
        keyResend = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay * 1_000_000)
            guard !Task.isCancelled, let self, !self.closed else { return }
            await self.resendFailedKeys()
            guard !self.closed else { return }
            self.ensureKeyDistribution()
        }
    }

    /// The keys that did not reach a device, sent again: each the key and slot that was meant for
    /// it, to devices still in the call (the normal distribution skips devices marked as served).
    private func resendFailedKeys() async {
        var keys = [ownKey]
        let pendingKey = rotation.pending?.key
        if let pendingKey { keys.append(pendingKey) }
        for batch in keyResendQueue.take(members: Set(callDevices.keys), validKeys: keys) {
            guard !closed else { return }
            // The pending rotation's key goes again with the rotation that follows (to everyone it
            // did not surely reach, same bytes and slot): not twice in one round.
            if batch.key == pendingKey { continue }
            let sent = await sendKey(batch.key, index: batch.index, to: batch.devices)
            if batch.key == ownKey {
                for device in sent.served { keySharedWith[device] = callDevices[device] }
            }
        }
    }

    private func receiveKeys(_ message: ToDeviceMessage) {
        guard !closed else { return }
        // Every number is read failably (CallKeyLogic.parseKeyMessage): a sent_ts or index outside
        // the integer range drops the value or the message instead of crashing (Q1).
        guard message.eventType == Self.keysEventType,
              let parsed = CallKeyLogic.parseKeyMessage(message.content, roomId: roomId) else { return }
        let device = parsed.deviceId
        // Element Call's mapping (CallKeyLogic.keyIdentities): the sender's membership decides the
        // LiveKit identity; a key without one yet waits for it. `sent_ts` places the key in its
        // sender's membership (ReceivedKeyStore.isStale).
        receivedKeys.add(userId: message.senderId, deviceId: device, memberId: parsed.memberId, index: parsed.index,
                         key: parsed.key, sentTs: parsed.sentTs)
        applyReceivedKeys()
        if !callDevices.keys.contains(CallDevice(userId: message.senderId, deviceId: device)) {
            scheduleMembershipCheck()
        }
    }

    /// Whether in-app sharing ("Share screen" without the broadcast sheet) sees other apps too.
    /// Only with ScreenCaptureKit, which needs iOS 27 on the device and the iOS 27 SDK at build
    /// time: an IPA built with an older Xcode has LiveKit's ScreenCaptureKit path compiled out and
    /// records only Diddy, also on iOS 27. With the extension in the app the whole screen always
    /// goes through it, which works on every iOS and with every Xcode.
    static var sharesWholeScreen: Bool {
        #if canImport(ScreenCaptureKit)
        if #available(iOS 27.0, *) { return !BroadcastPicker.isAvailable }
        #endif
        return false
    }

    // MARK: Members

    /// What other people do. Deafened means silence, and the join itself is not news to anyone.
    fileprivate func playForOthers(_ sound: Sound) {
        guard connected, !leaving, !deafened else { return }
        Sounds.shared.play(sound)
    }

    func watchShare(_ identity: String) {
        guard !watchedShares.contains(identity) else { return }
        watchedShares.insert(identity)
        applyShareAudio()
        applyPlaybackVolumes()
    }

    func stopWatchingShare(_ identity: String) {
        guard watchedShares.remove(identity) != nil else { return }
        applyShareAudio()
        applyPlaybackVolumes()
    }

    /// The sound of a share plays only while you watch it (#206).
    private func applyShareAudio() {
        for participant in liveKitRoom.remoteParticipants.values {
            guard let identity = participant.identity?.stringValue else { continue }
            let wanted = watchedShares.contains(identity)
            for case let publication as LiveKit.RemoteTrackPublication in participant.audioTracks
                where publication.source == .screenShareAudio && publication.isEnabled != wanted {
                Task { try? await publication.set(enabled: wanted) }
            }
        }
    }

    /// Forgets Watch for shares that ended, then applies the sound rule to new tracks.
    private func pruneWatchedShares() {
        var sharing = Set<String>()
        for participant in liveKitRoom.remoteParticipants.values
            where participant.videoTracks.contains(where: { $0.source == .screenShareVideo }) {
            if let identity = participant.identity?.stringValue { sharing.insert(identity) }
        }
        let kept = watchedShares.intersection(sharing)
        if kept != watchedShares {
            watchedShares = kept
            applyPlaybackVolumes()
        }
        applyShareAudio()
    }

    fileprivate func refreshMembers() {
        guard !closed else { return }
        pruneWatchedShares()
        noteMissingKeys()
        var result: [CallMember] = []
        let local = liveKitRoom.localParticipant
        // Speaking is held for 0.6 s after the server stops saying so (no flicker between words).
        var speakingNow = Set<String>()
        if local.isSpeaking { speakingNow.insert(local.identity?.stringValue ?? ownIdentity) }
        for participant in liveKitRoom.remoteParticipants.values where participant.isSpeaking {
            if let identity = participant.identity?.stringValue { speakingNow.insert(identity) }
        }
        let speaking = extras.speakers(speakingNow)
        result.append(member(for: local, isLocal: true, speaking: speaking))
        for participant in liveKitRoom.remoteParticipants.values.sorted(by: { ($0.identity?.stringValue ?? "") < ($1.identity?.stringValue ?? "") }) {
            result.append(member(for: participant, isLocal: false, speaking: speaking))
        }
        // Whoever Matrix says is in the call but LiveKit has not delivered. Without this they are
        // simply missing from the call. Identities we cannot read could be any of them, so then
        // nothing is added rather than showing somebody twice.
        let unreadable = liveKitRoom.remoteParticipants.values.contains { participant in
            participant.identity.flatMap { Self.split(identity: $0.stringValue) } == nil
        }
        if !unreadable {
            let present = Set(result.map(\.userId))
            for userId in account.summary(for: roomId)?.callParticipants ?? [] where !present.contains(userId) {
                let profile = account.profiles[userId]
                result.append(CallMember(
                    id: "matrix:\(userId)", userId: userId,
                    name: account.name(of: userId), avatarUrl: profile?.avatarUrl,
                    isLocal: false, isSpeaking: false, microphoneOn: true, isConnecting: true,
                    talkingToAgent: agentTalkingUsers.contains(userId)
                ))
            }
        }
        result = Self.onePerPerson(result)
        account.resolveProfiles(result.map(\.userId), in: roomId)
        // LiveKit reports speaking several times a second; publishing an unchanged list redrew
        // the whole call stage with its video views every time.
        if result != members { members = result }
        // the whole-screen share (broadcast extension) is a track of its own, not LiveKit's capture
        let sharing = local.isScreenShareEnabled() || broadcastPublication != nil
        if sharing != screenSharing { screenSharing = sharing }
        if outgoing != .none, someoneElseIsHere { stopOutgoingRing() }
    }

    /// One tile per person: your computer and the iPhone that works as its camera and microphone
    /// are two devices of one person (like the desktop's stage). The device that shares its screen
    /// keeps the tile's id (Watch and the share volume go to it), otherwise your own device, then
    /// the first; the camera comes from whichever sends one, the microphone counts as on when one is.
    static func onePerPerson(_ members: [CallMember]) -> [CallMember] {
        var order: [String] = []
        var byUser: [String: CallMember] = [:]
        for member in members {
            guard let known = byUser[member.userId] else {
                order.append(member.userId)
                byUser[member.userId] = member
                continue
            }
            let memberFirst: Bool
            if (known.screenShare == nil) != (member.screenShare == nil) {
                memberFirst = member.screenShare != nil
            } else {
                memberFirst = member.isLocal && !known.isLocal
            }
            let primary = memberFirst ? member : known
            let other = memberFirst ? known : member
            var merged = primary
            merged.camera = primary.camera ?? other.camera
            merged.screenShare = primary.screenShare ?? other.screenShare
            merged.isSpeaking = primary.isSpeaking || other.isSpeaking
            merged.microphoneOn = primary.microphoneOn || other.microphoneOn
            merged.isConnecting = primary.isConnecting && other.isConnecting
            merged.talkingToAgent = primary.talkingToAgent || other.talkingToAgent
            byUser[member.userId] = merged
        }
        return order.compactMap { byUser[$0] }
    }

    private func member(for participant: LiveKit.Participant, isLocal: Bool, speaking: Set<String>) -> CallMember {
        let identity = participant.identity?.stringValue ?? (isLocal ? ownIdentity : UUID().uuidString)
        let userId = Self.split(identity: identity)?.userId ?? identity
        let known = account.profiles[userId]
        var screen: LiveKit.VideoTrack?
        var camera: LiveKit.VideoTrack?
        for publication in participant.videoTracks {
            guard let track = publication.track as? LiveKit.VideoTrack, !publication.isMuted else { continue }
            if publication.source == .screenShareVideo { screen = track } else if publication.source == .camera { camera = track }
        }
        return CallMember(
            id: identity,
            userId: userId,
            name: known?.name ?? participant.name.flatMap { $0.isEmpty ? nil : $0 } ?? account.name(of: userId),
            avatarUrl: known?.avatarUrl,
            isLocal: isLocal,
            isSpeaking: (isLocal && extras.ownSpeaking) || speaking.contains(identity),
            microphoneOn: isLocal ? microphoneOn : participant.isMicrophoneEnabled(),
            screenShare: screen,
            camera: camera,
            talkingToAgent: !isLocal && agentTalkingUsers.contains(userId),
            shareHasAudio: participant.audioTracks.contains { $0.source == .screenShareAudio }
        )
    }
}

extension CallSession: LiveKit.RoomDelegate {
    nonisolated func room(_ room: LiveKit.Room, participantDidConnect participant: LiveKit.RemoteParticipant) {
        Task { @MainActor in
            guard !self.closed else { return }
            // Their membership may reach us after LiveKit does; a room update brings it as well.
            self.scheduleMembershipCheck()
            self.refreshMembers()
            self.playForOthers(.userJoined)
        }
    }

    nonisolated func room(_ room: LiveKit.Room, participantDidDisconnect participant: LiveKit.RemoteParticipant) {
        let identity = participant.identity?.stringValue
        Task { @MainActor in
            self.companionParticipantLeft(identity)
            self.scheduleMembershipCheck()
            self.refreshMembers()
            self.playForOthers(.userLeft)
        }
    }

    nonisolated func room(_ room: LiveKit.Room, didUpdateSpeakingParticipants participants: [LiveKit.Participant]) {
        Task { @MainActor in self.refreshMembers() }
    }

    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.RemoteParticipant, didSubscribeTrack publication: LiveKit.RemoteTrackPublication) {
        Task { @MainActor in
            self.applyPlaybackVolumes()
            self.refreshMembers()
        }
    }

    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.RemoteParticipant, didUnsubscribeTrack publication: LiveKit.RemoteTrackPublication) {
        Task { @MainActor in self.refreshMembers() }
    }

    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.Participant, trackPublication: LiveKit.TrackPublication, didUpdateIsMuted isMuted: Bool) {
        Task { @MainActor in self.refreshMembers() }
    }

    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.Participant, didUpdateName name: String) {
        Task { @MainActor in self.refreshMembers() }
    }

    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.RemoteParticipant, didPublishTrack publication: LiveKit.RemoteTrackPublication) {
        Task { @MainActor in
            self.refreshMembers()
            if publication.source == .screenShareVideo { self.playForOthers(.screenShareStarted) }
        }
    }

    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.RemoteParticipant, didUnpublishTrack publication: LiveKit.RemoteTrackPublication) {
        Task { @MainActor in
            self.refreshMembers()
            if publication.source == .screenShareVideo { self.playForOthers(.screenShareStopped) }
        }
    }

    /// LiveKit's word on whether it can decrypt someone's track (KeyDecryption).
    nonisolated func room(_ room: LiveKit.Room, trackPublication: LiveKit.TrackPublication, didUpdateE2EEState state: LiveKit.E2EEState) {
        let sid = trackPublication.sid
        let decryption: KeyDecryption.State
        switch state {
        case .ok, .key_ratcheted: decryption = .decrypting
        case .missing_key, .decryption_failed: decryption = .failing
        default: decryption = .unknown
        }
        Task { @MainActor in
            guard !self.closed else { return }
            // The publication's participant is internal to LiveKit: found by the track's sid.
            // Our own tracks are not looked at (remote participants only).
            guard let identity = self.liveKitRoom.remoteParticipants.values
                .first(where: { $0.trackPublications[sid] != nil })?.identity?.stringValue else { return }
            self.keyDecryption.update(identity: identity, track: sid.stringValue, state: decryption)
            self.applyReceivedKeys()
            self.noteMissingKeys()
        }
    }

    nonisolated func room(_ room: LiveKit.Room, didDisconnectWithError error: LiveKit.LiveKitError?) {
        Task { @MainActor in
            // LiveKit has given up reconnecting. Without this the call UI would stay up, silently dead.
            guard self.connected, !self.leaving else { return }
            self.onDropped?()
        }
    }

    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.LocalParticipant, didPublishTrack publication: LiveKit.LocalTrackPublication) {
        Task { @MainActor in self.refreshMembers() }
    }

    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.LocalParticipant, didUnpublishTrack publication: LiveKit.LocalTrackPublication) {
        Task { @MainActor in self.refreshMembers() }
    }

    nonisolated func room(_ room: LiveKit.Room, didUpdateConnectionState connectionState: LiveKit.ConnectionState, from oldConnectionState: LiveKit.ConnectionState) {
        Task { @MainActor in
            guard !self.closed else { return }
            DiagLog.shared.write("call: LiveKit \(oldConnectionState) -> \(connectionState)")
            switch connectionState {
            case .connected: self.state = "Voice connected"
            case .reconnecting: self.state = "Reconnecting…"
            case .disconnected: self.state = "Disconnected"
            default: break
            }
        }
    }
}

/// One camera in the call's camera menu (#201).
struct CameraChoice: Identifiable, Hashable {
    let id: String
    let name: String

    /// "Front camera", "Back camera", "Back ultra wide camera" instead of the system's long names.
    static func name(for device: AVCaptureDevice) -> String {
        switch device.position {
        case .front: return "Front camera"
        case .back:
            switch device.deviceType {
            case .builtInUltraWideCamera: return "Back ultra wide camera"
            case .builtInTelephotoCamera: return "Back telephoto camera"
            default: return "Back camera"
            }
        default: return device.localizedName
        }
    }
}

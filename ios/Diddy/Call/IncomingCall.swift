import MatrixRustSDK
import SwiftUI

/// A direct message call ringing on this device.
@MainActor
final class IncomingCall: Identifiable {
    let account: MatrixAccount
    let roomId: String
    var id: String { roomId }
    var callerId: String
    /// What a decline refers to. Until it has been found, declining only stops the ringing here.
    private(set) var notificationEventId: String?
    var onCancelled: (() -> Void)?

    private var timeline: Timeline?
    private var listener: TaskHandle?
    private var items: [TimelineItem] = []
    /// When the call membership made this device ring (ms since 1970), see RingLogic.
    private let ringStartedMs = UInt64(Date().timeIntervalSince1970 * 1000)
    /// The callers' memberships that ring now, by user id (RingLogic.Generation); a notification
    /// counts for this call only when it refers to one of them.
    private var generations: [String: RingLogic.Generation] = [:]
    private var rereading = false

    init(account: MatrixAccount, roomId: String, callerId: String) {
        self.account = account
        self.roomId = roomId
        self.callerId = callerId
    }

    var name: String { account.summary(for: roomId)?.name ?? account.name(of: callerId) }
    var avatarUrl: String? { account.profiles[callerId]?.avatarUrl ?? account.summary(for: roomId)?.avatarUrl }

    /// Room state says someone is in a call; the notification beside it, read from the timeline,
    /// says which event to decline and whether another of your devices already did.
    func watchTimeline() async {
        guard let room = account.room(roomId) else { return }
        await readGenerations(room)
        guard let timeline = try? await room.timeline() else { return }
        self.timeline = timeline
        listener = await timeline.addListener(listener: TimelineUpdates { [weak self] diffs in
            Task { @MainActor in self?.apply(diffs) }
        })
    }

    /// Reads the live call memberships of the room: which membership events ring now, per caller.
    private func readGenerations(_ room: MatrixRustSDK.Room) async {
        guard let events = try? await room.stateEvents(eventType: .callMember) else { return }
        let now = UInt64(Date().timeIntervalSince1970 * 1000)
        var result: [String: RingLogic.Generation] = [:]
        for event in events {
            guard let member = CallKeyLogic.member(of: CallMemberEvent(sender: event.sender, stateKey: event.stateKey,
                                                                        contentJson: event.contentJson, timestamp: event.timestamp),
                                                   now: now) else { continue }
            var generation = result[member.device.userId] ?? RingLogic.Generation(eventIds: [], createdMs: nil)
            if let eventId = event.eventId { generation.eventIds.insert(eventId) }
            generation.createdMs = max(generation.createdMs ?? 0, member.createdTs)
            result[member.device.userId] = generation
        }
        generations = result
    }

    /// A notification from a caller whose membership was not there yet when ringing started: read
    /// the memberships once more, then look at the timeline again.
    private func rereadGenerations() {
        guard !rereading, let room = account.room(roomId) else { return }
        rereading = true
        Task { [weak self] in
            await self?.readGenerations(room)
            guard let self, self.listener != nil else { return }
            self.apply([])
        }
    }

    func stopWatching() {
        listener?.cancel()
        listener = nil
        timeline = nil
    }

    private func apply(_ diffs: [TimelineDiff]) {
        for diff in diffs { ListDiff<TimelineItem>(diff).apply(to: &items) }
        // who is in the call now; the caller at least, should the room list lag behind
        let callers = Set((account.summary(for: roomId)?.callParticipants ?? []) + [callerId])
        for item in items.reversed() {
            guard let event = item.asEvent(), !event.isOwn,
                  case .rtcNotification(_, let declinedBy, _, _, _) = event.content,
                  case .eventId(let eventId) = event.eventOrTransactionId else { continue }
            let generation = generations[event.sender]
            if generation == nil, callers.contains(event.sender) { rereadGenerations() }
            // an earlier call's notification (the new one may still be decrypting, or the same
            // person called again soon after you declined) ends nothing: it must refer to the
            // membership that rings now
            let reference = RingLogic.reference(originalJson: event.lazyProvider.debugInfo().originalJson)
            switch RingLogic.judge(sentMs: UInt64(event.timestamp), sender: event.sender, declinedBy: declinedBy,
                                   ownUserId: account.userId, callers: Array(callers), ringStartedMs: ringStartedMs,
                                   reference: reference, generation: generation) {
            case .ignore:
                continue
            case .declined:
                onCancelled?()
            case .belongs:
                notificationEventId = eventId
            }
            return
        }
    }

    func decline() async {
        guard let notificationEventId, let room = account.room(roomId) else { return }
        try? await room.declineCall(rtcNotificationEventId: notificationEventId)
    }
}

/// Keeps the ringing screen above everything, sheets and the call screen included, in a window of
/// its own: a SwiftUI cover cannot appear while something else is being presented.
@MainActor
final class IncomingCallWindow {
    private var window: UIWindow?

    func show(_ call: IncomingCall, manager: CallManager) {
        guard window == nil,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive }) ?? UIApplication.shared.connectedScenes.first as? UIWindowScene
        else { return }
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        let host = UIHostingController(rootView: IncomingCallView(call: call, manager: manager).preferredColorScheme(DiddyTheme.current.isLight ? .light : .dark).tint(Theme.accent))
        host.view.backgroundColor = .clear
        window.rootViewController = host
        window.isHidden = false
        self.window = window
    }

    func hide() {
        window?.isHidden = true
        window = nil
    }
}

struct IncomingCallView: View {
    let call: IncomingCall
    @ObservedObject var manager: CallManager
    @State private var pulsing = false
    @State private var answering = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    /// iPhone in landscape: smaller avatar and less room under the buttons, so nothing is cut.
    private var compact: Bool { verticalSizeClass == .compact }

    var body: some View {
        ZStack {
            LinearGradient(colors: [Theme.accent.opacity(0.45), Theme.rail], startPoint: .top, endPoint: .center)
                .background(Theme.rail)
                .ignoresSafeArea()
            VStack(spacing: 18) {
                Spacer()
                ZStack {
                    Circle()
                        .stroke(Theme.online.opacity(pulsing ? 0 : 0.7), lineWidth: 3)
                        .frame(width: compact ? 88 : 132, height: compact ? 88 : 132)
                        .scaleEffect(pulsing ? 1.35 : 1)
                    AvatarView(url: call.avatarUrl, name: call.name, size: compact ? 80 : 120, account: call.account)
                }
                .accessibilityHidden(true)
                .onAppear {
                    guard !reduceMotion else { return }
                    withAnimation(.easeOut(duration: 1.3).repeatForever(autoreverses: false)) { pulsing = true }
                }
                Text(call.name)
                    .font(compact ? .title.bold() : .largeTitle.bold())
                    .foregroundStyle(Theme.text)
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                Text(L("ios.finalControls.incomingVoiceCall"))
                    .font(.headline)
                    .foregroundStyle(Theme.muted)
                Spacer()
                HStack(spacing: 64) {
                    action("Decline", systemImage: "phone.down.fill", color: Theme.danger) {
                        Task { await manager.declineIncoming() }
                    }
                    action("Accept", systemImage: "phone.fill", color: Theme.online) {
                        answering = true
                        manager.answerIncoming()
                    }
                }
                .padding(.bottom, compact ? 0 : 48)
                .disabled(answering)
            }
            .padding(compact ? 12 : 24)
        }
        .accessibilityAddTraits(.isModal)
    }

    private func action(_ title: String, systemImage: String, color: Color, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            VStack(spacing: 8) {
                Image(systemName: systemImage)
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 76, height: 76)
                    .background(Circle().fill(color))
                Text(title).font(.subheadline).foregroundStyle(Theme.text)
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityAddTraits(.isButton)
    }
}

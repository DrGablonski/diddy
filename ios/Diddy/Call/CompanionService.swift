import Foundation
import MatrixRustSDK
import UIKit

/// The iPhone side of "Use iPhone as Camera & Mic" (CompanionProtocol.swift): listens on every
/// account for a request from your own computer, offers it (a sheet, or a notification while the
/// app is in the background) and hands the computer's later commands to the running call.
@MainActor
final class CompanionService: ObservableObject {
    static let shared = CompanionService()

    /// A request waiting for your answer.
    struct Pending: Identifiable, Equatable {
        let accountId: String
        let request: CompanionProtocol.Request
        /// When it reached this phone (seconds since 1970).
        var receivedAt: Double = Date().timeIntervalSince1970
        var id: String { request.id }

        var expired: Bool {
            CompanionProtocol.requestExpired(request, receivedAt: receivedAt, now: Date().timeIntervalSince1970)
        }
    }

    @Published var pending: Pending? {
        didSet { if pending?.id != oldValue?.id { scheduleExpiry() } }
    }
    /// Closes the question once the computer stopped waiting for the answer.
    private var expiry: Task<Void, Never>?
    weak var calls: CallManager?
    private var handles: [String: TaskHandle] = [:]
    private weak var model: AppModel?
    /// Requests the computer called off (`end`), also before this phone joined for them: a join
    /// that still waits for the last call to end must not start (CompanionProtocol.mayStartMedia).
    private var cancelled: [String] = []

    func isCancelled(_ requestId: String) -> Bool { cancelled.contains(requestId) }
    /// Requests the computer confirmed after this phone joined (`confirmed`, CompanionProtocol.joinGate),
    /// with when the confirmation arrived (`CompanionProtocol.monotonicSeconds`, Q8).
    private var confirmed: [(requestId: String, at: Double)] = []

    func confirmedAt(_ requestId: String) -> Double? { confirmed.first { $0.requestId == requestId }?.at }

    private init() {}

    func setUp(model: AppModel) {
        self.model = model
        calls = model.calls
    }

    /// Starts listening on an account (each login is a device of its own).
    func attach(_ account: MatrixAccount) {
        guard handles[account.id] == nil else { return }
        handles[account.id] = account.client.subscribeToCustomToDeviceMessages(
            eventTypes: [CompanionProtocol.requestType, CompanionProtocol.controlType],
            listener: ToDeviceListener { [weak self, weak account] message in
                Task { @MainActor in
                    guard let self, let account else { return }
                    self.receive(message, account: account)
                }
            }
        )
    }

    func detach(accountId: String) {
        handles.removeValue(forKey: accountId)?.cancel()
        if pending?.accountId == accountId { pending = nil }
    }

    private func receive(_ message: ToDeviceMessage, account: MatrixAccount) {
        switch message.eventType {
        case CompanionProtocol.requestType:
            guard let request = CompanionProtocol.parseRequest(message.content),
                  CompanionProtocol.accepts(sender: message.senderId, ownUserId: account.userId,
                                            encrypted: message.encryptionInfo != nil,
                                            requestDevice: request.deviceId, ownDeviceId: account.deviceId)
            else {
                DiagLog.shared.write("companion: ignored a request (not from an own device, or not encrypted)")
                return
            }
            // The computer called it off already: its end can overtake the request (Q10).
            guard !isCancelled(request.id) else {
                DiagLog.shared.write("companion: ignored a request the computer had already called off")
                return
            }
            let offer = Pending(accountId: account.id, request: request)
            // a late sync can bring a request the computer gave up on long ago
            guard !offer.expired else {
                DiagLog.shared.write("companion: ignored an expired request from device \(request.deviceId)")
                return
            }
            DiagLog.shared.write("companion: request for \(request.roomId) from device \(request.deviceId)")
            pending = offer
            if UIApplication.shared.applicationState != .active {
                LocalNotifications.shared.announceCompanion(account: account, roomId: request.roomId,
                                                            roomName: request.roomName)
            }
        case CompanionProtocol.controlType:
            guard message.senderId == account.userId, message.encryptionInfo != nil,
                  let control = CompanionProtocol.parseControl(message.content) else { return }
            if control.end {
                // Also the computer's answer to a join it no longer waited for: remembered, so a
                // join on its way does not start, and an open question closes.
                cancelled.append(control.requestId)
                if cancelled.count > 32 { cancelled.removeFirst(cancelled.count - 32) }
                if let offer = pending, CompanionProtocol.endsRequest(control, requestId: offer.id) {
                    DiagLog.shared.write("companion: the computer called the request off")
                    pending = nil
                    removeNotification(for: offer)
                }
            }
            if control.confirmed, !control.end, confirmedAt(control.requestId) == nil {
                confirmed.append((control.requestId, CompanionProtocol.monotonicSeconds))
                if confirmed.count > 32 { confirmed.removeFirst(confirmed.count - 32) }
            }
            guard let session = calls?.current, session.companion?.requestId == control.requestId else { return }
            if control.end {
                DiagLog.shared.write("companion: the computer ended it")
                // only this call: a newer join started meanwhile goes on
                Task { await self.calls?.leave(only: session) }
                return
            }
            Task { await session.applyCompanionControl(control) }
        default:
            break
        }
    }

    private func scheduleExpiry() {
        expiry?.cancel()
        expiry = nil
        guard let offer = pending else { return }
        let left = CompanionProtocol.secondsLeft(offer.request, receivedAt: offer.receivedAt, now: Date().timeIntervalSince1970)
        expiry = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(max(left, 0) * 1_000_000_000))
            guard !Task.isCancelled, let self, self.pending?.id == offer.id else { return }
            DiagLog.shared.write("companion: the computer stopped waiting, request closed")
            self.pending = nil
            self.removeNotification(for: offer)
        }
    }

    private func removeNotification(for offer: Pending) {
        guard let account = model?.accounts.first(where: { $0.id == offer.accountId }) else { return }
        LocalNotifications.shared.removeCompanion(account: account, roomId: offer.request.roomId)
    }

    /// "Join": joins the call as camera, microphone and/or screen of the computer.
    func accept(media: CompanionProtocol.Media) {
        guard let pending, let account = model?.accounts.first(where: { $0.id == pending.accountId }) else { return }
        self.pending = nil
        // the sheet may have stayed open past the end (app suspended meanwhile)
        guard !pending.expired else {
            DiagLog.shared.write("companion: join refused, the computer stopped waiting")
            removeNotification(for: pending)
            return
        }
        // The deadline goes with the call: checked again right before camera and microphone start.
        let companion = CallSession.Companion(requestId: pending.request.id, deviceId: pending.request.deviceId, media: media,
                                              deadline: CompanionProtocol.deadline(pending.request, receivedAt: pending.receivedAt),
                                              confirmsJoin: pending.request.confirmsJoin)
        let name = pending.request.roomName.isEmpty ? (account.summary(for: pending.request.roomId)?.name ?? "Call") : pending.request.roomName
        Task { await calls?.join(account: account, roomId: pending.request.roomId, roomName: name, showCallScreen: true, companion: companion) }
    }

    /// "Not now": tells the computer, so it stops waiting.
    func decline() {
        guard let pending, let account = model?.accounts.first(where: { $0.id == pending.accountId }) else { return }
        self.pending = nil
        let content = CompanionProtocol.state(requestId: pending.request.id, deviceId: account.deviceId, joined: false,
                                              media: CompanionProtocol.Media(camera: false, microphone: false, screen: false))
        Task {
            _ = try? await account.client.sendEncryptedToDeviceMessage(
                eventType: CompanionProtocol.stateType,
                recipients: [account.userId: [pending.request.deviceId]],
                content: content
            )
        }
    }
}

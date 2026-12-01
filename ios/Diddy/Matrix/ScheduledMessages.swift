import Foundation
import MatrixRustSDK

/// "Send later" for one account: schedules messages on the server (MSC4140 delayed events) or on
/// this iPhone, sends the local ones when they are due and keeps the server ones in line with the
/// server's list. The rules are in SendLaterLogic.swift, like the desktop's sendLaterLogic.ts.
///
/// The Rust SDK has no API for delayed events, so the server calls go over HTTP. It also cannot
/// encrypt an event without sending it: in encrypted chats the message waits on the iPhone and
/// goes out through `Room.sendRaw`, which encrypts with the room's current keys at that time.
@MainActor
final class ScheduledMessageStore: ObservableObject {
    private static var stores: [String: ScheduledMessageStore] = [:]

    static func of(_ account: MatrixAccount) -> ScheduledMessageStore {
        if let store = stores[account.id] { return store }
        let store = ScheduledMessageStore(account: account)
        stores[account.id] = store
        return store
    }

    typealias Scheduled = SendLaterLogic.Scheduled

    @Published private(set) var items: [Scheduled] = []
    /// Scheduled on the server by another device (desktop, another iPhone).
    @Published private(set) var others: [SendLaterLogic.ServerMessage] = []
    /// Whether the homeserver lists MSC4140; nil until asked.
    @Published private(set) var serverSupport: Bool?
    /// Rooms whose encryption is known, for the route shown before scheduling.
    @Published private(set) var encryptedRooms: [String: Bool] = [:]
    /// Rooms where a message went out late, with the text to show there once.
    @Published var lateNotices: [String: String] = [:]

    private weak var account: MatrixAccount?
    private let accountId: String
    private var timer: Timer?
    private var lastServerSync: Date?
    private var syncing = false
    /// Local messages taken for sending (due, or "Send Now") until the server took them or the try
    /// failed: Cancel and Edit wait meanwhile (SendLaterLogic.canChange).
    @Published private(set) var sendingIds: Set<String> = []

    /// Cancel and Edit are possible for this message now (not while it is being sent).
    func canChange(_ item: Scheduled) -> Bool { SendLaterLogic.canChange(item, sending: sendingIds) }

    private init(account: MatrixAccount) {
        self.account = account
        self.accountId = account.id
        items = Self.load(accountId: account.id)
    }

    // MARK: Storage

    private static func key(_ accountId: String) -> String { "diddy.scheduledMessages.\(accountId)" }

    private static func load(accountId: String) -> [Scheduled] {
        guard let data = UserDefaults.standard.data(forKey: key(accountId)),
              let list = try? JSONDecoder().decode([Scheduled].self, from: data) else { return [] }
        return list
    }

    private func save() {
        if let data = try? JSONEncoder().encode(items) { UserDefaults.standard.set(data, forKey: Self.key(accountId)) }
    }

    private func remove(_ ids: Set<String>) {
        guard items.contains(where: { ids.contains($0.id) }) else { return }
        items.removeAll { ids.contains($0.id) }
        save()
    }

    private var homeserver: String {
        (try? account?.client.session().homeserverUrl) ?? ""
    }

    private var maxDelayKey: String { "diddy.delayedEventsMaxMs.\(homeserver)" }

    /// The longest delay the server accepts, learned from M_MAX_DELAY_EXCEEDED (seconds).
    var knownMaxDelay: TimeInterval? {
        let ms = UserDefaults.standard.double(forKey: maxDelayKey)
        return ms > 0 ? ms / 1000 : nil
    }

    // MARK: Route

    /// Asks the server and the room what is possible (called when a chat opens).
    func prepare(roomId: String) async {
        if serverSupport == nil { serverSupport = await checkServerSupport() }
        if encryptedRooms[roomId] == nil, let room = account?.room(roomId) {
            encryptedRooms[roomId] = await room.isEncrypted()
        }
    }

    func routePreview(roomId: String, sendAt: Date, preferLocal: Bool) -> SendLaterLogic.RouteChoice {
        SendLaterLogic.chooseRoute(serverSupport: serverSupport ?? false, delay: sendAt.timeIntervalSinceNow,
                                   maxDelay: knownMaxDelay, encrypted: encryptedRooms[roomId] ?? true,
                                   canEncryptAhead: false, preferLocal: preferLocal)
    }

    private func checkServerSupport() async -> Bool {
        guard let account,
              let json = try? await account.clientRequest("/_matrix/client/versions"),
              let features = json["unstable_features"] as? [String: Any] else { return false }
        return features[SendLaterLogic.feature] as? Bool ?? false
    }

    // MARK: Scheduling

    /// Schedules a text message; returns where it waits.
    @discardableResult
    func schedule(roomId: String, content: [String: Any], draftText: String, replyEventId: String?,
                  sendAt: Date, preferLocal: Bool) async -> SendLaterLogic.RouteChoice {
        await prepare(roomId: roomId)
        var choice = routePreview(roomId: roomId, sendAt: sendAt, preferLocal: preferLocal)
        var delayId: String?
        if choice.route == .server {
            do {
                delayId = try await scheduleOnServer(roomId: roomId, content: content, delay: sendAt.timeIntervalSinceNow)
            } catch let error as ClientAPIError where error.maxDelay != nil {
                let limit = error.maxDelay?.maxDelayMs.map { Double($0) } ?? max(0, sendAt.timeIntervalSinceNow * 1000 - 1)
                UserDefaults.standard.set(limit, forKey: maxDelayKey)
                choice = SendLaterLogic.RouteChoice(route: .local, reason: .tooFarForServer)
            } catch {
                choice = SendLaterLogic.RouteChoice(route: .local, reason: .serverFailed)
            }
        }
        let now = Date()
        items.append(Scheduled(id: UUID().uuidString, accountId: accountId, roomId: roomId, sendAt: sendAt, createdAt: now,
                               route: choice.route, reason: choice.reason, delayId: delayId,
                               contentJSON: SendLaterLogic.json(content), draftText: draftText, replyEventId: replyEventId))
        save()
        wake()
        return choice
    }

    private static func path(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? value
    }

    private func scheduleOnServer(roomId: String, content: [String: Any], delay: TimeInterval) async throws -> String {
        guard let account else { throw DiddyError(L("ios.errorsExtra.notSignedIn")) }
        let txnId = "diddy-later-\(UUID().uuidString)"
        let ms = max(0, Int((delay * 1000).rounded()))
        // The delay parameter on the normal send endpoint, as Synapse and matrix-js-sdk do it.
        let path = "/_matrix/client/v3/rooms/\(Self.path(roomId))/send/m.room.message/\(Self.path(txnId))?\(SendLaterLogic.delayParam)=\(ms)"
        let json = try await account.clientRequest(path, body: content, method: "PUT")
        guard let delayId = json["delay_id"] as? String else {
            // A server that ignored the parameter would have sent it already.
            throw DiddyError(L("ios.errorsExtra.theServerDidNotScheduleTheMessage"))
        }
        return delayId
    }

    private static let delayedPrefix = "/_matrix/client/unstable/org.matrix.msc4140/delayed_events"

    /// Sends or cancels a server message. Newer servers take `/{id}/{action}`, Synapse the action in the body.
    private func updateOnServer(_ delayId: String, action: String) async throws {
        guard let account else { return }
        do {
            _ = try await account.clientRequest("\(Self.delayedPrefix)/\(Self.path(delayId))", body: ["action": action])
        } catch let error as ClientAPIError where error.errcode == "M_UNRECOGNIZED" {
            _ = try await account.clientRequest("\(Self.delayedPrefix)/\(Self.path(delayId))/\(action)", body: [:])
        }
    }

    /// Thrown when the server no longer has the message: it was sent or cancelled already.
    struct AlreadyGone: LocalizedError {
        var errorDescription: String? { "The server already sent or cancelled this message." }
    }

    /// Thrown by Cancel and Edit while the message is being handed to the server.
    struct BeingSent: LocalizedError {
        var errorDescription: String? { "This message is being sent right now." }
    }

    func sendNow(_ item: Scheduled) async throws {
        if item.route == .server, let delayId = item.delayId {
            try await serverAction(delayId, action: "send") { self.remove([item.id]) }
        } else {
            // already on its way (it came due meanwhile): sending it again would post it twice
            guard !sendingIds.contains(item.id), items.contains(where: { $0.id == item.id }) else { return }
            await deliver([item], dueAt: nil)
        }
    }

    /// Cancels the entry as the row showed it. Throws `AlreadyGone` when it was sent, cancelled or
    /// replaced meanwhile (a late tap of an old row), so Edit never loads a sent message.
    func cancel(_ item: Scheduled) async throws {
        _ = try await take(item)
    }

    /// Edit: takes the message off the schedule and returns the saved entry, only once it was
    /// really removed (here, and on the server for server ones).
    func takeForEdit(_ item: Scheduled) async throws -> Scheduled {
        try await take(item)
    }

    private func take(_ item: Scheduled) async throws -> Scheduled {
        switch SendLaterLogic.cancelCheck(item, in: items, sending: sendingIds) {
        case .gone: throw AlreadyGone()
        // On its way already: removing it would only hide a message that still goes out.
        case .beingSent: throw BeingSent()
        case .remove: break
        }
        if item.route == .server, let delayId = item.delayId {
            try await serverAction(delayId, action: "cancel") { self.remove([item.id]) }
        } else {
            remove([item.id])
        }
        return item
    }

    func sendNow(other: SendLaterLogic.ServerMessage) async throws {
        try await serverAction(other.delayId, action: "send") { self.others.removeAll { $0.delayId == other.delayId } }
    }

    func cancel(other: SendLaterLogic.ServerMessage) async throws {
        try await serverAction(other.delayId, action: "cancel") { self.others.removeAll { $0.delayId == other.delayId } }
    }

    private func serverAction(_ delayId: String, action: String, done: () -> Void) async throws {
        do {
            try await updateOnServer(delayId, action: action)
            done()
        } catch let error as ClientAPIError where error.errcode == "M_NOT_FOUND" {
            done()
            throw AlreadyGone()
        }
        lastServerSync = nil
        wake()
    }

    // MARK: Running

    /// Sends what is due and plans the next check. Called on start, when sync runs and when the app comes back.
    func wake() {
        timer?.invalidate()
        timer = nil
        guard let account, account.syncState == .running else { return }
        sendDue()
        if lastServerSync.map({ Date().timeIntervalSince($0) > 60 }) ?? true { Task { await syncServer() } }
        let wait = SendLaterLogic.nextDueIn(items.filter { !sendingIds.contains($0.id) }, now: Date()) ?? 60
        timer = Timer.scheduledTimer(withTimeInterval: min(max(wait + 0.05, 1), 30), repeats: false) { [weak self] _ in
            Task { @MainActor in self?.wake() }
        }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    private func sendDue() {
        let due = SendLaterLogic.due(items, now: Date()).filter { !sendingIds.contains($0.id) }
        guard !due.isEmpty else { return }
        // taken at once, so the next timer round does not pick them again
        sendingIds.formUnion(due.map(\.id))
        Task { await deliver(due, dueAt: Date()) }
    }

    /// Hands local messages to the server. They stay saved, marked as being sent, until the server
    /// took them: an app ended in between sends them on the next start instead of losing them.
    /// `dueAt`: when the timer found them due (for the "sent late" notice); nil for "Send Now".
    private func deliver(_ batch: [Scheduled], dueAt: Date?) async {
        let ids = Set(batch.map(\.id))
        sendingIds.formUnion(ids)
        // Saved as being sent by a run that ended before it knew the outcome (Q7).
        let uncertain = Set(items.filter { ids.contains($0.id) && SendLaterLogic.uncertain($0) }.map(\.id))
        items = SendLaterLogic.markSending(items, ids: ids, now: Date())
        save()
        for planned in batch {
            // Cancelled or edited meanwhile (before it was locked): nothing goes out.
            guard let item = SendLaterLogic.handOver(planned, in: items) else {
                sendingIds.remove(planned.id)
                continue
            }
            let attempt = await sendLocal(item, uncertain: uncertain.contains(item.id))
            items = SendLaterLogic.afterAttempt(items, id: item.id, attempt: attempt, now: Date())
            save()
            sendingIds.remove(item.id)
            if attempt == .sent, let dueAt, SendLaterLogic.wasSentLate(sendAt: item.sendAt, sentAt: dueAt) {
                let when = SendLaterLogic.formatSendAt(item.sendAt, now: dueAt, clock: ChatSettings.time)
                lateNotices[item.roomId] = "A scheduled message was sent late: it was due \(when), but Diddy was not open."
            }
        }
    }

    private func sendLocal(_ item: Scheduled, uncertain: Bool = false) async -> SendLaterLogic.Attempt {
        guard let account, let room = account.room(item.roomId), room.membership() == .joined else {
            lateNotices[item.roomId] = "A scheduled message could not be sent: you are no longer in this chat."
            return .impossible
        }
        do {
            // only a room known to be unencrypted goes the plain way; unknown counts as encrypted
            if (try? await room.latestEncryptionState()) != .notEncrypted {
                // Only the SDK can encrypt, and it picks its own transaction id (the pinned SDK has
                // no send that takes ours). The content carries a marker instead; a send an ended
                // app may have finished is looked up by it before it goes out again (Q7).
                guard let content = SendLaterLogic.markedContent(item) else {
                    lateNotices[item.roomId] = "A scheduled message could not be sent: its content is damaged."
                    return .impossible
                }
                if uncertain {
                    switch await SentMarkerSearch.find(item, in: room, ownUserId: account.userId) {
                    case .found:
                        DiagLog.shared.write("send later: an earlier run had sent it already, not sending again")
                        return .sent
                    case .unknown:
                        // Not sent twice: looked at again in a minute.
                        lateNotices[item.roomId] = "A scheduled message is being checked before it goes out again. Diddy tries again in a minute."
                        return .failed
                    case .notFound:
                        break
                    }
                }
                _ = try await room.sendRaw(eventType: "m.room.message", content: content, requestConfigOverride: nil)
            } else {
                // the same transaction id on every attempt: the server posts it only once
                guard let data = item.contentJSON.data(using: .utf8),
                      let content = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                    lateNotices[item.roomId] = "A scheduled message could not be sent: its content is damaged."
                    return .impossible
                }
                let txnId = SendLaterLogic.transactionId(item)
                _ = try await account.clientRequest("/_matrix/client/v3/rooms/\(Self.path(item.roomId))/send/m.room.message/\(Self.path(txnId))",
                                                    body: content, method: "PUT")
            }
            return .sent
        } catch {
            // Keep it and try again in a minute (no network, sync not ready yet).
            lateNotices[item.roomId] = "A scheduled message could not be sent yet (\(error.friendlyMessage)). Diddy tries again in a minute."
            return .failed
        }
    }

    private func syncServer() async {
        guard !syncing, let account else { return }
        if serverSupport == nil { serverSupport = await checkServerSupport() }
        guard serverSupport == true else { return }
        syncing = true
        defer { syncing = false }
        let requestedAt = Date()
        guard let json = try? await account.clientRequest(Self.delayedPrefix) else { return }
        lastServerSync = Date()
        let result = SendLaterLogic.reconcile(items, server: SendLaterLogic.parseDelayedEvents(json), requestedAt: requestedAt)
        remove(Set(result.gone.map(\.id)))
        // Encrypted ones from other devices cannot be read here (and may be Element Call's).
        others = result.others.filter { $0.type == "m.room.message" }
    }
}

/// Looks through the newest events of a room for one this account sent with a send-later marker
/// (SendLaterLogic.markerKey). The server has only ciphertext; the SDK's timeline decrypts, and
/// each item's decrypted JSON carries the marker (as DiddyOptionsFeed reads it).
@MainActor
enum SentMarkerSearch {
    enum Result { case found, notFound, unknown }

    private static let pageSize: UInt16 = 50
    private static let maxPages = 4

    static func find(_ item: SendLaterLogic.Scheduled, in room: Room, ownUserId: String) async -> Result {
        let configuration = TimelineConfiguration(
            focus: .live(hideThreadedEvents: false), filter: .all, internalIdPrefix: "diddy-sendlater",
            dateDividerMode: .daily, trackReadReceipts: .disabled, reportUtds: false
        )
        guard let timeline = try? await room.timelineWithConfiguration(configuration: configuration) else { return .unknown }
        final class Box: @unchecked Sendable { var items: [TimelineItem] = [] }
        let box = Box()
        let listener = await timeline.addListener(listener: TimelineUpdates { diffs in
            Task { @MainActor in for diff in diffs { ListDiff<TimelineItem>(diff).apply(to: &box.items) } }
        })
        defer { listener.cancel() }
        var complete = false
        for _ in 0..<maxPages {
            do {
                if try await timeline.paginateBackwards(numEvents: pageSize) { complete = true; break }
            } catch {
                return .unknown
            }
            // the listener delivers on its own thread
            try? await Task.sleep(nanoseconds: 300_000_000)
            if contains(box.items, item, ownUserId: ownUserId) { return .found }
            // older than the first attempt: it is not further back
            if let oldest = box.items.compactMap({ $0.asEvent()?.timestamp }).min(),
               let since = item.sendingSince, Double(oldest) / 1000 < since.timeIntervalSince1970 - 60 {
                complete = true
                break
            }
        }
        try? await Task.sleep(nanoseconds: 300_000_000)
        if contains(box.items, item, ownUserId: ownUserId) { return .found }
        // An own event that cannot be decrypted might be it: do not send twice on a guess.
        let ownUndecryptable = box.items.contains { timelineItem in
            guard let event = timelineItem.asEvent(), event.sender == ownUserId,
                  case .msgLike(let content) = event.content, case .unableToDecrypt = content.kind else { return false }
            return true
        }
        return complete && !ownUndecryptable ? .notFound : .unknown
    }

    private static func contains(_ items: [TimelineItem], _ item: SendLaterLogic.Scheduled, ownUserId: String) -> Bool {
        items.contains { timelineItem in
            guard let event = timelineItem.asEvent(), event.isRemote, event.sender == ownUserId,
                  let json = event.lazyProvider.debugInfo().originalJson else { return false }
            return SendLaterLogic.isSent(item, eventJson: json, ownUserId: ownUserId)
        }
    }
}

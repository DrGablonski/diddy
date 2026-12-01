import Foundation

/// Which call notification (`org.matrix.msc4075.rtc.notification`) in a ringing direct message
/// belongs to the call that rings right now. The timeline may first show the notification of an
/// earlier call, for example while the new one is still being decrypted; that one must neither
/// end the ringing nor be the one a decline refers to. Foundation only: Tools/ring_check tests it.
enum RingLogic {
    /// A notification sent this long before the ringing started belongs to an earlier call.
    /// Same as Element Call's upper limit for a notification's lifetime.
    static let maximumAgeMs: UInt64 = 120_000

    /// A notification that does not name the membership it rings for counts as an earlier call's
    /// when it was sent this long before that membership was created (clocks differ a little).
    static let createdSlackMs: UInt64 = 10_000

    /// The call that rings: the caller's live call memberships (`call.member` event ids) and when
    /// the newest of them was created. A notification belongs to it when it refers to one of
    /// those events (`m.relates_to` of type `m.reference`, as Element Call and Diddy send it).
    struct Generation: Equatable {
        var eventIds: Set<String>
        var createdMs: UInt64?
    }

    enum Verdict: Equatable {
        /// Not this call's: look at the next one, end nothing.
        case ignore
        /// This call's notification: the one to decline.
        case belongs
        /// This call's notification, and you declined it on another device: stop ringing.
        case declined
    }

    /// - Parameters:
    ///   - sentMs: the notification's origin_server_ts.
    ///   - callers: who is in the call now (call memberships of the room), never you.
    ///   - ringStartedMs: when the membership made this device ring.
    ///   - reference: the membership event the notification refers to, if it says.
    ///   - generation: the sender's memberships that ring now; nil when they could not be read.
    ///     Then a declined notification may be an earlier call's (the same person calling again
    ///     soon after) and is passed over: it must not end the new ring.
    /// A decline from another device ends the ring only when the notification refers to one of
    /// the ringing memberships (`m.reference`); without that it may belong to an earlier call.
    static func judge(sentMs: UInt64, sender: String, declinedBy: [String], ownUserId: String,
                      callers: [String], ringStartedMs: UInt64,
                      reference: String? = nil, generation: Generation? = nil) -> Verdict {
        guard sender != ownUserId, callers.contains(sender) else { return .ignore }
        guard sentMs + maximumAgeMs >= ringStartedMs else { return .ignore }
        let declined = declinedBy.contains(ownUserId)
        guard let generation else { return declined ? .ignore : .belongs }
        if let reference, !generation.eventIds.isEmpty {
            guard generation.eventIds.contains(reference) else { return .ignore }
            return declined ? .declined : .belongs
        }
        // Not tied to the ringing membership by a reference: the time alone cannot tell this
        // call's notification from one of a call a few seconds earlier (the same person calling
        // again 5 s after you declined). Such a decline ends nothing; the ring stops when you
        // pick up elsewhere, the caller leaves, or it times out.
        if declined { return .ignore }
        if let created = generation.createdMs, sentMs + createdSlackMs < created { return .ignore }
        return .belongs
    }

    /// The membership event a notification refers to, from its raw JSON (`content.m.relates_to`
    /// with `rel_type` `m.reference`); relations stay readable in encrypted events too.
    static func reference(originalJson: String?) -> String? {
        guard let data = originalJson?.data(using: .utf8),
              let event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let content = event["content"] as? [String: Any],
              let relation = content["m.relates_to"] as? [String: Any],
              relation["rel_type"] as? String == "m.reference",
              let eventId = relation["event_id"] as? String, eventId.hasPrefix("$")
        else { return nil }
        return eventId
    }
}

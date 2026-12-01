import Foundation

/// Which call notification (`org.matrix.msc4075.rtc.notification`) in a ringing direct message
/// belongs to the call that rings right now. The timeline may first show the notification of an
/// earlier call, for example while the new one is still being decrypted; that one must neither
/// end the ringing nor be the one a decline refers to. Foundation only: Tools/ring_check tests it.
enum RingLogic {
    /// A notification sent this long before the ringing started belongs to an earlier call.
    /// Same as Element Call's upper limit for a notification's lifetime.
    static let maximumAgeMs: UInt64 = 120_000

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
    static func judge(sentMs: UInt64, sender: String, declinedBy: [String], ownUserId: String,
                      callers: [String], ringStartedMs: UInt64) -> Verdict {
        guard sender != ownUserId, callers.contains(sender) else { return .ignore }
        guard sentMs + maximumAgeMs >= ringStartedMs else { return .ignore }
        return declinedBy.contains(ownUserId) ? .declined : .belongs
    }
}

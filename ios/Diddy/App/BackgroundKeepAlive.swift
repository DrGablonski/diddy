import AVFoundation
import os
import UIKit

/// Keeps Diddy running in the background, so sync goes on and new messages can be shown as local
/// notifications.
///
/// A free Apple ID cannot use Apple's push service (its provisioning profile has no
/// `aps-environment`), so nothing can wake a suspended app. iOS does let an app run on while it
/// plays audio (the `audio` background mode, which voice channels already need). This plays
/// silence, mixed with other apps, so music and other sounds carry on as before.
///
/// It costs battery, so it is a setting, and iOS can still end the app (low memory, a restart).
@MainActor
final class BackgroundKeepAlive {
    static let shared = BackgroundKeepAlive()

    private let log = Logger(subsystem: "app.diddy.ios", category: "keepalive")
    private var engine: AVAudioEngine?
    private var observers: [NSObjectProtocol] = []
    /// `AVAudioEngineConfigurationChange` of the running engine.
    private var engineObserver: NSObjectProtocol?
    /// Looks again shortly after a start (`scheduleRecheck`), or tries again after a failed one.
    private var recheck: Task<Void, Never>?
    /// Starts that failed in a row (the audio session may still belong to a call that is ending).
    private var failedStarts = 0
    /// The silence plays right now. Read from the engine: a route or sample rate change, or a call
    /// releasing the audio session, stops it without asking, and then it has to start again.
    var isRunning: Bool { engine?.isRunning ?? false }

    private init() {}

    func setUp() {
        guard observers.isEmpty else { return }
        let center = NotificationCenter.default
        let refresh: (Notification) -> Void = { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
        observers = [
            center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main, using: refresh),
            center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.stop(deactivate: true) }
            },
            // A phone call or Siri pauses the silence; once they are done it has to start again.
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                let ended = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
                    .flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .ended
                Task { @MainActor in
                    guard let self, ended else { return }
                    self.stop(deactivate: false)
                    self.refresh()
                }
            },
            center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    self.teardown()
                    self.refresh()
                }
            },
            // headphones in or out, AirPlay: the engine may have stopped with it
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.engine != nil, !self.isRunning else { return }
                    self.log.info("engine stopped after a route change, starting again")
                    self.refresh()
                }
            },
        ]
    }

    private var shouldRun: Bool {
        LocalNotifications.isEnabled
            && UIApplication.shared.applicationState != .active
            // A call owns the audio session and keeps the app running by itself.
            && !Sounds.shared.inCall
    }

    /// Starts or stops as the setting, the app state and calls require.
    func refresh() {
        if shouldRun {
            start()
        } else if engine != nil {
            stop(deactivate: !Sounds.shared.inCall)
        }
    }

    private func start() {
        guard !isRunning else { return }
        // an engine iOS stopped is built anew: its old format may not fit the new route
        teardown()
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)

            let engine = AVAudioEngine()
            let player = AVAudioPlayerNode()
            guard let format = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1),
                  let silence = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 44_100),
                  let samples = silence.floatChannelData?[0]
            else {
                scheduleRetry()
                return
            }
            silence.frameLength = silence.frameCapacity
            samples.update(repeating: 0, count: Int(silence.frameLength))
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: format)
            player.scheduleBuffer(silence, at: nil, options: .loops)
            try engine.start()
            player.play()
            self.engine = engine
            engineObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
            ) { [weak self, weak engine] _ in
                Task { @MainActor in
                    guard let self, let engine, self.engine === engine else { return }
                    self.log.info("audio configuration changed, starting again")
                    self.teardown()
                    self.refresh()
                }
            }
            failedStarts = 0
            scheduleRecheck()
            log.info("running in the background")
        } catch {
            log.error("could not keep running: \(error.localizedDescription, privacy: .public)")
            scheduleRetry()
        }
    }

    /// A start failed (for example while a call that just hung up still holds the audio session):
    /// try again after 1, 2, 5, 10, then every 30 s, as long as running in the background is needed.
    private func scheduleRetry() {
        failedStarts += 1
        let delays: [UInt64] = [1, 2, 5, 10, 30]
        let delay = delays[min(failedStarts - 1, delays.count - 1)]
        recheck?.cancel()
        recheck = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            guard !Task.isCancelled, let self, self.shouldRun, !self.isRunning else { return }
            self.log.info("trying again to keep running (\(self.failedStarts, privacy: .public) failed)")
            self.refresh()
        }
    }

    /// - Parameter deactivate: false when someone else (a call) takes the session over.
    func stop(deactivate: Bool) {
        recheck?.cancel()
        recheck = nil
        failedStarts = 0
        guard engine != nil else { return }
        teardown()
        if deactivate {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        log.info("stopped")
    }

    private func teardown() {
        if let engineObserver { NotificationCenter.default.removeObserver(engineObserver) }
        engineObserver = nil
        engine?.stop()
        engine = nil
    }

    /// Not everything that stops the engine says so: LiveKit releases the audio session a moment
    /// after a call ended in the background, right after this started. Looks again a few times;
    /// a stopped engine would let iOS suspend the app, and notifications would stop.
    private func scheduleRecheck() {
        recheck?.cancel()
        recheck = Task { [weak self] in
            for delay in [1, 2, 5] as [UInt64] {
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                guard !Task.isCancelled, let self else { return }
                if self.shouldRun, !self.isRunning {
                    self.log.info("engine stopped right after the start, starting again")
                    self.refresh()
                    return
                }
            }
        }
    }
}

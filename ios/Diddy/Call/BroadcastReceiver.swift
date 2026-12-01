import AVFoundation
import CoreImage
import CoreVideo
import Foundation
import ImageIO
import Network
import UIKit

/// The app side of `DiddyBroadcast`: listens on 127.0.0.1 while you share the whole screen,
/// takes one connection, tells the extension how to record (`config`) and turns its JPEG pictures
/// into pixel buffers and its sound into PCM buffers for the call (BroadcastWire.swift).
/// Everything runs on its own queue; `onEvent` and the sinks are called there too. `onEvent`
/// gets the receiver along, so the call can ignore events of a receiver it has replaced.
final class BroadcastReceiver: @unchecked Sendable {
    enum Event {
        case connected
        case ended
    }

    private let queue = DispatchQueue(label: "app.diddy.broadcast.receiver", qos: .userInitiated)
    /// Decodes and scales on the GPU, only while Diddy is the active app: iOS does not let apps
    /// in the background submit GPU work, and the share would freeze there (`renderOnCPU`).
    private let context = CIContext(options: [.cacheIntermediates: false])
    private let deviceRGB = CGColorSpaceCreateDeviceRGB()
    /// Diddy is the active app; until the first look, assume it is not (the CPU path always works).
    private var appActive = false
    private var appObservers: [NSObjectProtocol] = []
    private let lock = NSLock()
    private var listener: NWListener?
    private var connection: NWConnection?
    private var parser = BroadcastWire.Parser()
    private var pool: CVPixelBufferPool?
    private var poolSize = CGSize.zero
    private var frameSink: ((CVPixelBuffer) -> Void)?
    private var audioSink: ((AVAudioPCMBuffer) -> Void)?
    private var finished = false
    private var config: BroadcastWire.Config
    private let onEvent: (BroadcastReceiver, Event) -> Void
    private var stats = Stats()

    /// What arrived from the extension since the last `takeStats()` (the call logs it every 10 s).
    struct Stats {
        var frames = 0
        var delivered = 0
        var sounds = 0
    }

    init(config: BroadcastWire.Config, onEvent: @escaping (BroadcastReceiver, Event) -> Void) {
        self.config = config
        self.onEvent = onEvent
        let center = NotificationCenter.default
        appObservers = [
            center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { [weak self] _ in
                self?.setAppActive(true)
            },
            // inactive already: the step into the background may come between two pictures
            center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: nil) { [weak self] _ in
                self?.setAppActive(false)
            },
            center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { [weak self] _ in
                self?.setAppActive(false)
            },
        ]
        Task { @MainActor [weak self] in
            let active = UIApplication.shared.applicationState == .active
            self?.setAppActive(active)
        }
    }

    deinit {
        appObservers.forEach { NotificationCenter.default.removeObserver($0) }
    }

    private func setAppActive(_ active: Bool) {
        lock.withLock { appActive = active }
    }

    /// Starts listening. Throws when the port cannot be opened.
    func start() throws {
        guard let port = NWEndpoint.Port(rawValue: BroadcastWire.port) else { return }
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        parameters.allowLocalEndpointReuse = true
        let listener = try NWListener(using: parameters, on: port)
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        listener.stateUpdateHandler = { [weak self] state in
            if case .failed = state { self?.finish() }
        }
        lock.withLock { self.listener = listener }
        listener.start(queue: queue)
    }

    /// Where the pictures go once the call has a track for them; until then they are dropped.
    func setSink(_ sink: ((CVPixelBuffer) -> Void)?) {
        lock.withLock { frameSink = sink }
    }

    /// New settings while sharing (sound of other apps on or off).
    func update(config: BroadcastWire.Config) {
        let connection = lock.withLock { () -> NWConnection? in
            self.config = config
            return self.connection
        }
        connection?.send(content: BroadcastWire.encode(.config, config.encoded()), completion: .contentProcessed { _ in })
    }

    /// The counts since the last call, then starts counting afresh.
    func takeStats() -> Stats {
        lock.withLock {
            let taken = stats
            stats = Stats()
            return taken
        }
    }

    /// Where the sound of other apps goes; nil drops it.
    func setAudioSink(_ sink: ((AVAudioPCMBuffer) -> Void)?) {
        lock.withLock { audioSink = sink }
    }

    /// Closes everything; the extension sees the connection go and ends the broadcast. The call
    /// stopped it, so no `.ended` follows (it would end whatever share runs by then), and no
    /// picture or sound goes to the sinks any more.
    func stop() {
        let (listener, connection) = lock.withLock { () -> (NWListener?, NWConnection?) in
            finished = true
            let taken = (self.listener, self.connection)
            self.listener = nil
            self.connection = nil
            frameSink = nil
            audioSink = nil
            return taken
        }
        listener?.cancel()
        connection?.cancel()
    }

    private func accept(_ connection: NWConnection) {
        let taken = lock.withLock { () -> Bool in
            guard self.connection == nil, !finished else { return false }
            self.connection = connection
            return true
        }
        // one broadcast at a time; anything else on the port is turned away
        guard taken else {
            connection.cancel()
            return
        }
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.finish()
            default: break
            }
        }
        connection.start(queue: queue)
        // how to record: the extension cannot read the app's settings itself
        let config = lock.withLock { self.config }
        connection.send(content: BroadcastWire.encode(.config, config.encoded()), completion: .contentProcessed { _ in })
        receive(on: connection)
    }

    private func receive(on connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 512 * 1024) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            if let data, !data.isEmpty {
                for message in self.parser.push(data) { self.handle(message) }
            }
            if isComplete || error != nil || self.parser.failed {
                self.finish()
                return
            }
            self.receive(on: connection)
        }
    }

    private func handle(_ message: BroadcastWire.Message) {
        switch message.kind {
        case .hello:
            guard !lock.withLock({ finished }) else { return }
            onEvent(self, .connected)
        case .frame:
            let sink = lock.withLock { () -> ((CVPixelBuffer) -> Void)? in
                stats.frames += 1
                return frameSink
            }
            guard let sink, let buffer = pixelBuffer(fromJPEG: message.payload) else { return }
            sink(buffer)
            lock.withLock { stats.delivered += 1 }
        case .audio:
            guard let sink = lock.withLock({ audioSink }), let buffer = Self.pcmBuffer(fromAudio: message.payload) else { return }
            sink(buffer)
            lock.withLock { stats.sounds += 1 }
        case .bye:
            finish()
        case .config:
            break // only the app sends these
        }
    }

    /// The sound as the extension recorded it (the mixer converts it to the call's format):
    /// interleaved in one buffer, or non-interleaved split into one buffer per channel.
    private static func pcmBuffer(fromAudio payload: Data) -> AVAudioPCMBuffer? {
        guard let decoded = BroadcastWire.AudioHeader.decode(payload) else { return nil }
        let (header, samples) = decoded
        var description = AudioStreamBasicDescription(
            mSampleRate: header.sampleRate, mFormatID: header.formatID, mFormatFlags: header.formatFlags,
            mBytesPerPacket: header.bytesPerPacket, mFramesPerPacket: header.framesPerPacket,
            mBytesPerFrame: header.bytesPerFrame, mChannelsPerFrame: header.channelsPerFrame,
            mBitsPerChannel: header.bitsPerChannel, mReserved: 0
        )
        guard let format = AVAudioFormat(streamDescription: &description),
              let ranges = header.bufferRanges(sampleBytes: samples.count),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: header.frameCount) else { return nil }
        buffer.frameLength = header.frameCount
        let targets = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
        guard targets.count == ranges.count else { return nil }
        for (target, range) in zip(targets, ranges) {
            guard let memory = target.mData else { return nil }
            let count = min(range.count, Int(target.mDataByteSize))
            let start = samples.startIndex + range.lowerBound
            samples.copyBytes(to: memory.assumingMemoryBound(to: UInt8.self), from: start..<(start + count))
        }
        return buffer
    }

    /// The picture in a pixel buffer for the call. In front: Core Image on the GPU. Otherwise
    /// ImageIO decodes and Core Graphics draws on the CPU (about as costly as the decoding itself,
    /// a few ms for 1080p), which iOS allows in the background.
    private func pixelBuffer(fromJPEG data: Data) -> CVPixelBuffer? {
        autoreleasepool { () -> CVPixelBuffer? in
            let onGPU = lock.withLock { appActive }
            if onGPU {
                guard let image = CIImage(data: data), let buffer = makeBuffer(size: image.extent.size) else { return nil }
                context.render(image, to: buffer)
                return buffer
            }
            guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
                  let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
                  let buffer = makeBuffer(size: CGSize(width: image.width, height: image.height)),
                  renderOnCPU(image, into: buffer) else { return nil }
            return buffer
        }
    }

    /// A BGRA buffer of this size from the pool (made anew when the size changes).
    private func makeBuffer(size: CGSize) -> CVPixelBuffer? {
        guard size.width >= 1, size.height >= 1 else { return nil }
        if pool == nil || size != poolSize {
            let attributes: [String: Any] = [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: Int(size.width),
                kCVPixelBufferHeightKey as String: Int(size.height),
                kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
                kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
            ]
            var created: CVPixelBufferPool?
            CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attributes as CFDictionary, &created)
            pool = created
            poolSize = size
        }
        guard let pool else { return nil }
        var buffer: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &buffer)
        return buffer
    }

    /// Draws the decoded picture straight into the buffer's memory (BGRA is 32-bit little-endian
    /// with the alpha byte first), no GPU involved.
    private func renderOnCPU(_ image: CGImage, into buffer: CVPixelBuffer) -> Bool {
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        guard let base = CVPixelBufferGetBaseAddress(buffer),
              let bitmap = CGContext(data: base, width: width, height: height, bitsPerComponent: 8,
                                     bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: deviceRGB,
                                     bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
        else { return false }
        bitmap.interpolationQuality = .none
        bitmap.setBlendMode(.copy)
        bitmap.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return true
    }

    /// The broadcast is over (ended in the extension or connection lost). After `stop()` nothing
    /// is left to close and nothing is reported (BroadcastEndRule).
    private func finish() {
        let first = lock.withLock { () -> Bool in
            let report = BroadcastEndRule.reportsEnd(stoppedHere: finished, wasRunning: listener != nil || connection != nil)
            finished = true
            let (listener, connection) = (self.listener, self.connection)
            self.listener = nil
            self.connection = nil
            frameSink = nil
            audioSink = nil
            listener?.cancel()
            connection?.cancel()
            return report
        }
        if first { onEvent(self, .ended) }
    }
}

import Foundation

/// Wire framing compatible with Pim's existing desktop viewer (`web/src/lib/computer-screen.ts`
/// and `packages/app/src/sockets.ts` — `rcdp.v2` binary video packets and JSON control messages).
public struct VideoFrameHeader: Codable, Equatable, Sendable {
	public let session_id: String
	public let sequence: UInt64
	public let codec_epoch: Int
	public let width_px: Int
	public let height_px: Int
	public let capture_timestamp_us: Int64
	public let codec: String
	public let keyframe: Bool

	public init(
		session_id: String,
		sequence: UInt64,
		codec_epoch: Int,
		width_px: Int,
		height_px: Int,
		capture_timestamp_us: Int64,
		codec: String = "h264",
		keyframe: Bool
	) {
		self.session_id = session_id
		self.sequence = sequence
		self.codec_epoch = codec_epoch
		self.width_px = width_px
		self.height_px = height_px
		self.capture_timestamp_us = capture_timestamp_us
		self.codec = codec
		self.keyframe = keyframe
	}
}

private struct VideoHeaderEnvelope: Codable {
	let direction: String
	let message: VideoFrameHeader
}

public enum MediaFramingError: Error, Equatable, Sendable {
	case packetTooLarge(Int)
	case invalidPacket
}

/// Binary packet encoder/decoder and Annex-B H.264 utilities matching `web/src/lib/computer-screen.ts`.
public enum MediaPlaneFraming {
	public static let defaultMaxPacketBytes = 2 * 1024 * 1024

	public static func helloJSON(capabilities: [String] = ["frame_ack.v1"]) -> String {
		let payload: [String: Any] = [
			"type": "hello",
			"payload": ["capabilities": capabilities],
		]
		let data = (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])) ?? Data()
		return String(data: data, encoding: .utf8) ?? "{\"type\":\"hello\",\"payload\":{\"capabilities\":[\"frame_ack.v1\"]}}"
	}

	public static func sessionOpenedJSON(sessionId: String, widthPx: Int, heightPx: Int) -> String {
		let payload: [String: Any] = [
			"type": "session_opened",
			"payload": [
				"session_id": sessionId,
				"geometry": [
					"width_px": widthPx,
					"height_px": heightPx,
				],
			],
		]
		let data = (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])) ?? Data()
		return String(data: data, encoding: .utf8) ?? "{}"
	}

	/// Encodes a binary video packet: `[u32 BE headerLength][u32 BE payloadLength][JSON header][Annex-B H.264]`.
	public static func encodeVideoPacket(
		frame: VideoFrameHeader,
		payload: Data,
		maxPacketBytes: Int = defaultMaxPacketBytes
	) throws -> Data {
		let encoder = JSONEncoder()
		encoder.outputFormatting = [.withoutEscapingSlashes]
		let headerBytes = try encoder.encode(VideoHeaderEnvelope(direction: "video", message: frame))
		let totalSize = 8 + headerBytes.count + payload.count
		guard totalSize <= maxPacketBytes else {
			throw MediaFramingError.packetTooLarge(totalSize)
		}

		var packet = Data(capacity: totalSize)
		var hLen = UInt32(headerBytes.count).bigEndian
		var pLen = UInt32(payload.count).bigEndian
		withUnsafeBytes(of: &hLen) { packet.append(contentsOf: $0) }
		withUnsafeBytes(of: &pLen) { packet.append(contentsOf: $0) }
		packet.append(headerBytes)
		packet.append(payload)
		return packet
	}

	/// Decodes a binary video packet into its header and payload, mirroring `readPacket()` in `computer-screen.ts`.
	public static func decodeVideoPacket(
		_ packet: Data,
		maxPacketBytes: Int = defaultMaxPacketBytes
	) throws -> (frame: VideoFrameHeader, payload: Data) {
		guard packet.count <= maxPacketBytes else {
			throw MediaFramingError.packetTooLarge(packet.count)
		}
		guard packet.count >= 8 else { throw MediaFramingError.invalidPacket }
		let headerLen = Int(readUInt32BE(packet, offset: 0))
		let payloadLen = Int(readUInt32BE(packet, offset: 4))
		guard headerLen > 0, 8 + headerLen + payloadLen <= packet.count else {
			throw MediaFramingError.invalidPacket
		}
		let headerData = packet.subdata(in: 8..<(8 + headerLen))
		guard let envelope = try? JSONDecoder().decode(VideoHeaderEnvelope.self, from: headerData),
			envelope.direction == "video"
		else {
			throw MediaFramingError.invalidPacket
		}
		let payload = packet.subdata(in: (8 + headerLen)..<(8 + headerLen + payloadLen))
		return (envelope.message, payload)
	}

	/// Converts VideoToolbox AVCC length-prefixed NAL units (plus SPS/PPS on keyframes) into
	/// Annex-B start-code (`00 00 00 01`) byte stream expected by browser WebCodecs `VideoDecoder`.
	public static func avccToAnnexB(
		avcc: Data,
		spsList: [Data],
		ppsList: [Data],
		isKeyframe: Bool,
		nalLengthSize: Int = 4
	) -> Data {
		let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]
		var out = Data()
		out.reserveCapacity(avcc.count + 64)
		if isKeyframe {
			for sps in spsList {
				out.append(contentsOf: startCode)
				out.append(sps)
			}
			for pps in ppsList {
				out.append(contentsOf: startCode)
				out.append(pps)
			}
		}
		var offset = 0
		while offset + nalLengthSize <= avcc.count {
			var nalLen = 0
			for i in 0..<nalLengthSize {
				nalLen = (nalLen << 8) | Int(avcc[offset + i])
			}
			offset += nalLengthSize
			guard nalLen > 0, offset + nalLen <= avcc.count else { break }
			out.append(contentsOf: startCode)
			out.append(avcc.subdata(in: offset..<(offset + nalLen)))
			offset += nalLen
		}
		return out
	}

	/// Extracts WebCodecs codec string (`avc1.PPCCLL`) from an Annex-B H.264 keyframe's SPS NAL unit,
	/// mirroring `h264Codec()` in `web/src/lib/computer-screen.ts`.
	public static func extractH264CodecString(from annexB: Data) -> String? {
		let bytes = [UInt8](annexB)
		var at = 0
		while at + 4 < bytes.count {
			let is3 = bytes[at] == 0 && bytes[at + 1] == 0 && bytes[at + 2] == 1
			let is4 = bytes[at] == 0 && bytes[at + 1] == 0 && bytes[at + 2] == 0 && bytes[at + 3] == 1
			if !is3 && !is4 {
				at += 1
				continue
			}
			let nal = at + (is3 ? 3 : 4)
			if nal + 3 < bytes.count && (bytes[nal] & 0x1F) == 7 {
				return String(format: "avc1.%02X%02X%02X", bytes[nal + 1], bytes[nal + 2], bytes[nal + 3])
			}
			at = nal
		}
		return nil
	}

	private static func readUInt32BE(_ data: Data, offset: Int) -> UInt32 {
		(UInt32(data[offset]) << 24)
			| (UInt32(data[offset + 1]) << 16)
			| (UInt32(data[offset + 2]) << 8)
			| UInt32(data[offset + 3])
	}
}

public enum OutboundStreamMessage: Equatable, Sendable {
	case control(String)
	case video(sequence: UInt64, keyframe: Bool, packet: Data)
}

public enum EnqueueVideoOutcome: Equatable, Sendable {
	case queued
	case droppedBackpressure
	case droppedAwaitingKeyframe
	case rejectedTooLarge
}

/// Priority & backpressure scheduler for live desktop streaming.
///
/// Guarantees:
/// - Control messages (stop/revoke/pause/session_opened/errors) ALWAYS preempt queued video frames.
/// - Bounded queue sizes and bounded message sizes prevent unbounded memory growth.
/// - When unacknowledged frames exceed `maxInFlightFrames`, delta frames are dropped cleanly and
///   `needsKeyframe` is raised so the encoder produces a fresh keyframe once the viewer catches up.
public final class MediaStreamScheduler: @unchecked Sendable {
	private let lock = NSLock()
	public let maxQueuedVideoFrames: Int
	public let maxInFlightFrames: UInt64
	public let maxMessageBytes: Int

	private var controlQueue: [String] = []
	private var videoQueue: [(sequence: UInt64, keyframe: Bool, packet: Data)] = []
	private var lastSentSequence: UInt64 = 0
	private var lastAckedSequence: UInt64 = 0
	private var awaitingKeyframe = false

	public init(
		maxQueuedVideoFrames: Int = 4,
		maxInFlightFrames: UInt64 = 8,
		maxMessageBytes: Int = MediaPlaneFraming.defaultMaxPacketBytes
	) {
		self.maxQueuedVideoFrames = max(1, maxQueuedVideoFrames)
		self.maxInFlightFrames = max(1, maxInFlightFrames)
		self.maxMessageBytes = maxMessageBytes
	}

	public var needsKeyframe: Bool {
		lock.lock()
		defer { lock.unlock() }
		return awaitingKeyframe
	}

	/// Enqueues a high-priority control message (stop, revoke, pause, session_opened, error).
	@discardableResult
	public func enqueueControl(_ text: String) -> Bool {
		guard text.utf8.count <= maxMessageBytes else { return false }
		lock.lock()
		controlQueue.append(text)
		lock.unlock()
		return true
	}

	/// Enqueues an encoded video packet, applying bounded size and backpressure rules.
	public func enqueueVideo(sequence: UInt64, keyframe: Bool, packet: Data) -> EnqueueVideoOutcome {
		guard packet.count <= maxMessageBytes else { return .rejectedTooLarge }
		lock.lock()
		defer { lock.unlock() }

		let inFlight = lastSentSequence >= lastAckedSequence ? (lastSentSequence - lastAckedSequence) : 0
		if awaitingKeyframe && !keyframe {
			return .droppedAwaitingKeyframe
		}
		if inFlight >= maxInFlightFrames || videoQueue.count >= maxQueuedVideoFrames {
			if keyframe {
				// Drop older stale video frames so the fresh keyframe starts cleanly.
				videoQueue.removeAll()
				awaitingKeyframe = false
				videoQueue.append((sequence, true, packet))
				return .queued
			}
			awaitingKeyframe = true
			return .droppedBackpressure
		}
		if keyframe {
			awaitingKeyframe = false
		}
		videoQueue.append((sequence, keyframe, packet))
		return .queued
	}

	/// Records a viewer `frame_ack` to release backpressure.
	public func recordFrameAck(sequence: UInt64) {
		lock.lock()
		if sequence > lastAckedSequence {
			lastAckedSequence = sequence
		}
		lock.unlock()
	}

	public func requestKeyframe() {
		lock.lock()
		awaitingKeyframe = true
		lock.unlock()
	}

	/// Pops the next outbound message: control messages ALWAYS preempt video frames.
	public func dequeueNext() -> OutboundStreamMessage? {
		lock.lock()
		defer { lock.unlock() }
		if !controlQueue.isEmpty {
			return .control(controlQueue.removeFirst())
		}
		guard !videoQueue.isEmpty else { return nil }
		let next = videoQueue.removeFirst()
		if next.sequence > lastSentSequence {
			lastSentSequence = next.sequence
		}
		return .video(sequence: next.sequence, keyframe: next.keyframe, packet: next.packet)
	}

	public func dropAllVideo() {
		lock.lock()
		videoQueue.removeAll()
		awaitingKeyframe = true
		lock.unlock()
	}
}

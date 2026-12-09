import CoreGraphics
import Foundation

/// Immutable description of a physical or virtual macOS display in Quartz global coordinates
/// (origin at top-left of the primary display; secondary monitors to the left or above have negative x/y).
public struct DisplayDescriptor: Codable, Equatable, Sendable {
	public let id: UInt32
	public let bounds: CGRect
	public let backingScaleFactor: Double
	public let isMain: Bool

	public init(id: UInt32, bounds: CGRect, backingScaleFactor: Double, isMain: Bool) {
		self.id = id
		self.bounds = bounds
		self.backingScaleFactor = max(1.0, backingScaleFactor)
		self.isMain = isMain
	}

	public var backingPixelWidth: Int {
		Int((bounds.width * backingScaleFactor).rounded())
	}

	public var backingPixelHeight: Int {
		Int((bounds.height * backingScaleFactor).rounded())
	}
}

/// Pure coordinate mapping for Retina and multi-display macOS setups.
///
/// Bridges three coordinate systems:
/// 1. Viewer normalized coordinates `[0, 1] × [0, 1]` (`web/src/lib/computer-screen.ts`).
/// 2. Capture/screenshot pixel coordinates (backing pixels or scaled capture pixels).
/// 3. Quartz global display points (top-left origin on primary display, used by `CGEvent` and `AXUIElement`).
/// 4. AppKit global screen coordinates (bottom-left origin on primary display, used by `NSScreen`).
public struct DisplayCoordinateMapper: Equatable, Sendable {
	public let displays: [DisplayDescriptor]

	public init(displays: [DisplayDescriptor]) {
		self.displays = displays
	}

	public var mainDisplay: DisplayDescriptor? {
		displays.first(where: \.isMain) ?? displays.first
	}

	/// Union bounding rectangle of all displays in Quartz global coordinates.
	public var virtualBounds: CGRect {
		guard let first = displays.first else { return .zero }
		return displays.dropFirst().reduce(first.bounds) { $0.union($1.bounds) }
	}

	/// Maps viewer normalized `[0, 1]` coordinates on a specific display to Quartz global points.
	public func normalizedToQuartzPoint(
		xNormalized: Double,
		yNormalized: Double,
		display: DisplayDescriptor
	) -> CGPoint {
		let cx = Self.clamp01(xNormalized)
		let cy = Self.clamp01(yNormalized)
		let x = display.bounds.origin.x + cx * display.bounds.width
		let y = display.bounds.origin.y + cy * display.bounds.height
		return CGPoint(x: x, y: y)
	}

	/// Maps a Quartz global point inside `display` back to normalized `[0, 1]` coordinates.
	public func quartzPointToNormalized(
		point: CGPoint,
		display: DisplayDescriptor
	) -> (x: Double, y: Double) {
		guard display.bounds.width > 0, display.bounds.height > 0 else { return (0, 0) }
		let x = Self.clamp01((point.x - display.bounds.origin.x) / display.bounds.width)
		let y = Self.clamp01((point.y - display.bounds.origin.y) / display.bounds.height)
		return (x, y)
	}

	/// Maps pixel coordinates on a Retina or scaled capture image of `display` to Quartz global points for `CGEvent`.
	public func capturePixelToQuartzPoint(
		pixelX: Double,
		pixelY: Double,
		display: DisplayDescriptor,
		captureWidthPx: Int,
		captureHeightPx: Int
	) -> CGPoint {
		guard captureWidthPx > 0, captureHeightPx > 0 else { return display.bounds.origin }
		let clampedX = min(Double(captureWidthPx), max(0.0, pixelX))
		let clampedY = min(Double(captureHeightPx), max(0.0, pixelY))
		let scaleX = display.bounds.width / Double(captureWidthPx)
		let scaleY = display.bounds.height / Double(captureHeightPx)
		return CGPoint(
			x: display.bounds.origin.x + clampedX * scaleX,
			y: display.bounds.origin.y + clampedY * scaleY
		)
	}

	/// Maps a Quartz global point (such as an `AXUIElement` position) into capture screenshot pixels
	/// so `desktop_read` coordinates match `desktop_look` pixels on Retina and multi-display setups.
	public func quartzPointToCapturePixel(
		point: CGPoint,
		display: DisplayDescriptor,
		captureWidthPx: Int,
		captureHeightPx: Int
	) -> (x: Int, y: Int) {
		guard display.bounds.width > 0, display.bounds.height > 0, captureWidthPx > 0, captureHeightPx > 0 else {
			return (0, 0)
		}
		let relX = (point.x - display.bounds.origin.x) / display.bounds.width
		let relY = (point.y - display.bounds.origin.y) / display.bounds.height
		let px = Int((relX * Double(captureWidthPx)).rounded())
		let py = Int((relY * Double(captureHeightPx)).rounded())
		return (px, py)
	}

	/// Maps a Quartz rectangle (e.g. AX element frame) into capture screenshot pixel coordinates.
	public func quartzRectToCapturePixels(
		rect: CGRect,
		display: DisplayDescriptor,
		captureWidthPx: Int,
		captureHeightPx: Int
	) -> (x: Int, y: Int, w: Int, h: Int) {
		guard display.bounds.width > 0, display.bounds.height > 0, captureWidthPx > 0, captureHeightPx > 0 else {
			return (0, 0, 0, 0)
		}
		let sx = Double(captureWidthPx) / display.bounds.width
		let sy = Double(captureHeightPx) / display.bounds.height
		let x = Int(((rect.origin.x - display.bounds.origin.x) * sx).rounded())
		let y = Int(((rect.origin.y - display.bounds.origin.y) * sy).rounded())
		let w = Int((rect.width * sx).rounded())
		let h = Int((rect.height * sy).rounded())
		return (x, y, w, h)
	}

	/// Converts an AppKit (bottom-left primary origin) point to Quartz (top-left primary origin).
	public func appKitToQuartzPoint(_ point: CGPoint) -> CGPoint {
		let mainHeight = mainDisplay?.bounds.height ?? 0
		return CGPoint(x: point.x, y: mainHeight - point.y)
	}

	/// Converts an AppKit (bottom-left primary origin) rectangle to Quartz (top-left primary origin).
	public func appKitToQuartzRect(_ rect: CGRect) -> CGRect {
		let mainHeight = mainDisplay?.bounds.height ?? 0
		return CGRect(
			x: rect.origin.x,
			y: mainHeight - (rect.origin.y + rect.height),
			width: rect.width,
			height: rect.height
		)
	}

	/// Returns the display whose Quartz bounds contain `point` (including negative secondary origins).
	public func displayContaining(quartzPoint point: CGPoint) -> DisplayDescriptor? {
		displays.first { $0.bounds.contains(point) }
	}

	private static func clamp01(_ value: Double) -> Double {
		guard value.isFinite else { return 0 }
		return min(1.0, max(0.0, value))
	}
}

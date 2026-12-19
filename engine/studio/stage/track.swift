// A private video pipe. Each frame carries its jaw, native Vision matte and source pixels.
// No face geometry or alpha masks are stored outside the rendering process.
import Foundation
import Vision

enum TrackingError: Error { case frame, buffer, subject, matte }

let width = 1280, height = 720
let input = FileHandle.standardInput, output = FileHandle.standardOutput
let segment = VNGeneratePersonSegmentationRequest()
segment.qualityLevel = .accurate
segment.outputPixelFormat = kCVPixelFormatType_OneComponent8
let detect = VNDetectFaceLandmarksRequest()

func analyze(_ frame: Data) throws {
    var buffer: CVPixelBuffer?
    let status = CVPixelBufferCreate(
        nil, width, height, kCVPixelFormatType_32BGRA,
        [kCVPixelBufferIOSurfacePropertiesKey as String: [:]] as CFDictionary, &buffer)
    guard status == kCVReturnSuccess, let pixel = buffer,
          CVPixelBufferLockBaseAddress(pixel, []) == kCVReturnSuccess else { throw TrackingError.buffer }
    let stride = CVPixelBufferGetBytesPerRow(pixel)
    frame.withUnsafeBytes { source in
        let dst = CVPixelBufferGetBaseAddress(pixel)!
        for y in 0..<height {
            memcpy(dst + y * stride, source.baseAddress! + y * width * 4, width * 4)
        }
    }
    CVPixelBufferUnlockBaseAddress(pixel, [])
    try VNImageRequestHandler(cvPixelBuffer: pixel, orientation: .up).perform([segment, detect])
    guard let faces = detect.results, faces.count == 1, let face = faces.first,
          let contour = face.landmarks?.faceContour, contour.pointCount == 17 else {
        throw TrackingError.subject
    }
    guard let mask = segment.results?.first?.pixelBuffer,
          CVPixelBufferLockBaseAddress(mask, .readOnly) == kCVReturnSuccess else { throw TrackingError.matte }
    defer { CVPixelBufferUnlockBaseAddress(mask, .readOnly) }
    let w = CVPixelBufferGetWidth(mask), h = CVPixelBufferGetHeight(mask)
    let pitch = CVPixelBufferGetBytesPerRow(mask)
    guard let bytes = CVPixelBufferGetBaseAddress(mask) else { throw TrackingError.matte }
    let box = face.boundingBox
    var header = [Float(w), Float(h)]
    for p in contour.normalizedPoints {
        header.append(Float((box.minX + box.width * p.x) * CGFloat(width)))
        header.append(Float((1 - box.minY - box.height * p.y) * CGFloat(height)))
    }
    try header.withUnsafeBytes { try output.write(contentsOf: Data($0)) }
    if pitch == w {
        try output.write(contentsOf: Data(bytesNoCopy: bytes, count: w * h, deallocator: .none))
    } else {
        for row in 0..<h {
            try output.write(contentsOf: Data(bytes: bytes + row * pitch, count: w))
        }
    }
    try output.write(contentsOf: frame)
}

do {
    let size = width * height * 4
    while var frame = try input.read(upToCount: size), !frame.isEmpty {
        while frame.count < size {
            guard let part = try input.read(upToCount: size - frame.count), !part.isEmpty else {
                throw TrackingError.frame
            }
            frame += part
        }
        try autoreleasepool { try analyze(frame) }
    }
} catch TrackingError.subject {
    exit(3)
} catch {
    exit(2)
}

import Foundation

// Native host timestamps may use JavaScript ISO milliseconds. Keep this parser
// separate from the reminder envelope's stricter canonical execution dates.
enum TransportDate {
    static func parse(_ value: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions.insert(.withFractionalSeconds)
        return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }
}

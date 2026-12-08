import SwiftUI
import UIKit

/// Native connection entry only. Restored desktops use the shared Web UI.
@MainActor
struct ConnectionWelcomeView: View {
    @Environment(\.colorScheme) private var colorScheme

    let onCloud: () -> Void
    let onComputer: () -> Void
    let isRestoring: Bool

    init(onCloud: @escaping () -> Void, onComputer: @escaping () -> Void, isRestoring: Bool = false) {
        self.onCloud = onCloud
        self.onComputer = onComputer
        self.isRestoring = isRestoring
    }

    var body: some View {
        GeometryReader { geometry in
            let isWide = geometry.size.width >= 560
            let isCompactHeight = geometry.size.height < 520
            ScrollView {
                Group {
                    if isRestoring {
                        // Connection choices must never flash while the saved
                        // connection is being restored.
                        NativeConnectionProgress(title: "正在恢复上次连接")
                            .accessibilityIdentifier("connectionRestoring")
                    } else {
                        firstConnection(isWide: isWide, isCompactHeight: isCompactHeight)
                    }
                }
                .frame(maxWidth: isWide ? 640 : 400)
                .padding(.horizontal, isWide ? 32 : 24)
                .padding(.vertical, isCompactHeight ? 16 : 28)
                .frame(maxWidth: .infinity, minHeight: geometry.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(palette.surface.ignoresSafeArea())
    }

    private var palette: WorkaNativePalette {
        WorkaNativePalette(colorScheme: colorScheme)
    }

    private func firstConnection(isWide: Bool, isCompactHeight: Bool) -> some View {
        VStack(spacing: isCompactHeight ? 22 : 36) {
            VStack(spacing: isCompactHeight ? 10 : 14) {
                FirstConnectionWorkaMark(palette: palette, size: isCompactHeight ? 64 : 84)
                Text("开始使用 Worka")
                    .font((isCompactHeight ? Font.title3 : Font.title2).weight(.semibold))
                    .foregroundStyle(palette.ink)
                Text("选择云端账号或连接运行中的电脑桌面")
                    .font(.subheadline)
                    .foregroundStyle(palette.muted)
            }
            .fixedSize(horizontal: false, vertical: true)
            .multilineTextAlignment(.center)

            // An even two-column split on wide containers (such as iPhone Duo's
            // inner display or outer landscape) divides cleanly across the fold.
            if isWide {
                HStack(alignment: .top, spacing: 16) {
                    cloudChoiceButton(minHeight: isCompactHeight ? 72 : 88)
                    computerChoiceButton(minHeight: isCompactHeight ? 72 : 88)
                }
            } else {
                VStack(spacing: 12) {
                    cloudChoiceButton(minHeight: 74)
                    computerChoiceButton(minHeight: 74)
                }
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func cloudChoiceButton(minHeight: CGFloat) -> some View {
        Button(action: onCloud) {
            FirstConnectionChoiceLabel(
                title: "使用云端",
                message: "登录账号后打开云桌面",
                systemImage: "cloud.fill",
                usesAccent: true,
                minHeight: minHeight,
                palette: palette
            )
        }
        .buttonStyle(FirstConnectionChoiceStyle(usesAccent: true, palette: palette))
        .accessibilityIdentifier("startCloud")
    }

    private func computerChoiceButton(minHeight: CGFloat) -> some View {
        Button(action: onComputer) {
            FirstConnectionChoiceLabel(
                title: "连接电脑",
                message: "扫描电脑上的连接二维码",
                systemImage: "desktopcomputer",
                usesAccent: false,
                minHeight: minHeight,
                palette: palette
            )
        }
        .buttonStyle(FirstConnectionChoiceStyle(usesAccent: false, palette: palette))
        .accessibilityIdentifier("startConnection")
    }
}

/// Mirrors design/themes/light/theme.json and design/themes/dark/theme.json
/// without adding a separate native theme engine.
struct WorkaNativePalette {
    let colorScheme: ColorScheme

    var ink: Color { color(0x0f172a, 0xe7e9ee) }
    var muted: Color { color(0x64748b, 0x9298a5) }
    var surface: Color { color(0xf8fafc, 0x171a20) }
    var card: Color { color(0xffffff, 0x1f242d) }
    var subtleFill: Color { colorScheme == .dark ? ink.opacity(0.08) : ink.opacity(0.05) }
    var pressedCard: Color { color(0xf1f5f9, 0x282e39) }
    var accent: Color { color(0x2563eb, 0x8baef2) }
    var accentStrong: Color { color(0x1d4ed8, 0xb5cbf7) }
    var accentForeground: Color { color(0xffffff, 0x171a20) }

    /// Adaptive UIKit surface matching the Web canvas token, avoiding pure
    /// white/black flashes when folding, unfolding or resizing Split View.
    static var uiSurfaceColor: UIColor {
        UIColor { traits in
            if traits.userInterfaceStyle == .dark {
                return UIColor(red: 0x17 / 255.0, green: 0x1a / 255.0, blue: 0x20 / 255.0, alpha: 1)
            }
            return UIColor(red: 0xf8 / 255.0, green: 0xfa / 255.0, blue: 0xfc / 255.0, alpha: 1)
        }
    }

    private func color(_ light: UInt32, _ dark: UInt32) -> Color {
        let value = colorScheme == .dark ? dark : light
        return Color(
            red: Double((value >> 16) & 0xff) / 255,
            green: Double((value >> 8) & 0xff) / 255,
            blue: Double(value & 0xff) / 255
        )
    }
}

/// Exact geometry and colors from src/web/WorkaMark.tsx, scaled proportionally.
@MainActor
private struct FirstConnectionWorkaMark: View {
    let palette: WorkaNativePalette
    let size: CGFloat

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 2.5, style: .circular)
                .fill(palette.ink.opacity(0.5))
                .frame(width: 7, height: 15)
                .rotationEffect(.degrees(-15))
                .position(x: 8, y: 12)

            RoundedRectangle(cornerRadius: 2.5, style: .circular)
                .fill(palette.accent)
                .frame(width: 7.5, height: 15)
                .rotationEffect(.degrees(15), anchor: UnitPoint(x: 3.7 / 7.5, y: 0.5))
                .position(x: 16.25, y: 12)

            Circle()
                .fill(.white)
                .frame(width: 2.6, height: 2.6)
                .position(x: 16.5, y: 15.5)
        }
        .frame(width: 24, height: 24)
        .scaleEffect(size / 24.0)
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

@MainActor
private struct FirstConnectionChoiceLabel: View {
    let title: String
    let message: String
    let systemImage: String
    let usesAccent: Bool
    let minHeight: CGFloat
    let palette: WorkaNativePalette

    var body: some View {
        HStack(spacing: 14) {
            ZStack {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(usesAccent ? palette.accentForeground.opacity(0.16) : palette.subtleFill)
                    .frame(width: 40, height: 40)
                Image(systemName: systemImage)
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(usesAccent ? palette.accentForeground : palette.accent)
            }
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(usesAccent ? palette.accentForeground : palette.ink)
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(usesAccent ? palette.accentForeground.opacity(0.86) : palette.muted)
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)

            Image(systemName: "chevron.right")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(usesAccent ? palette.accentForeground.opacity(0.72) : palette.muted.opacity(0.72))
                .accessibilityHidden(true)
        }
        .multilineTextAlignment(.leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .leading)
    }
}

private struct FirstConnectionChoiceStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let usesAccent: Bool
    let palette: WorkaNativePalette

    func makeBody(configuration: Configuration) -> some View {
        let isPressed = isEnabled && configuration.isPressed
        let fill = usesAccent
            ? (isPressed ? palette.accentStrong : palette.accent)
            : (isPressed ? palette.pressedCard : palette.card)
        let shadowColor = palette.colorScheme == .dark
            ? Color.black.opacity(usesAccent ? 0.28 : 0.22)
            : Color.black.opacity(usesAccent ? 0.12 : 0.05)

        return configuration.label
            .opacity(isEnabled ? 1 : 0.45)
            .background(
                fill,
                in: RoundedRectangle(cornerRadius: 18, style: .continuous)
            )
            .shadow(color: shadowColor, radius: isPressed ? 6 : 14, x: 0, y: isPressed ? 2 : 5)
            .scaleEffect(isPressed && !reduceMotion ? 0.98 : 1)
            .animation(reduceMotion ? nil : .spring(response: 0.24, dampingFraction: 0.78), value: isPressed)
            .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}

/// A small inline progress indicator without a modal card or introduction.
@MainActor
struct NativeConnectionProgress: View {
    let title: String

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
                .accessibilityHidden(true)
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .multilineTextAlignment(.center)
        .accessibilityElement(children: .combine)
    }
}

/// Compatibility for existing call sites, presented with Worka's icon-tile rhythm.
@MainActor
struct NativeStatusCard: View {
    let title: String
    let message: String
    let systemImage: String
    var isBusy = false

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(Color.accentColor.opacity(0.1))
                    .frame(width: 36, height: 36)
                if isBusy {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: systemImage)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(.tint)
                }
            }
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                if !message.isEmpty {
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Keep exact recovery messages separately discoverable.
        .accessibilityElement(children: .contain)
    }
}

@MainActor
struct NativeEmptyState: View {
    let title: String
    let message: String
    let systemImage: String

    var body: some View {
        VStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .fill(Color.secondary.opacity(0.12))
                    .frame(width: 44, height: 44)
                Image(systemName: systemImage)
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
            .accessibilityHidden(true)
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
            Text(message)
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
        .multilineTextAlignment(.center)
        .frame(maxWidth: 280)
        .padding(.vertical, 20)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }
}

extension View {
    /// Adapts modal page sheets across compact outer screens and regular inner
    /// displays (such as iPhone Duo unfolded and iPad).
    @ViewBuilder
    func workaPageSheet() -> some View {
        if #available(iOS 18.0, *) {
            self
                .presentationSizing(.page)
                .presentationCornerRadius(24)
                .presentationDragIndicator(.visible)
        } else {
            self
                .presentationCornerRadius(24)
                .presentationDragIndicator(.visible)
        }
    }

    /// Avoids half-height sheet clipping on compact-height viewports (such as iPhone Duo
    /// outer 678pt / inner 669pt or landscape Split View) so primary sheet actions remain immediately reachable.
    @ViewBuilder
    func workaCompactSheet(verticalSizeClass: UserInterfaceSizeClass?) -> some View {
        let detents: Set<PresentationDetent> = verticalSizeClass == .compact ? [.large] : [.fraction(0.78), .large]
        if #available(iOS 18.0, *) {
            self
                .presentationDetents(detents)
                .presentationSizing(.form)
                .presentationContentInteraction(.scrolls)
                .presentationCornerRadius(24)
                .presentationDragIndicator(.visible)
        } else {
            self
                .presentationDetents(detents)
                .presentationContentInteraction(.scrolls)
                .presentationCornerRadius(24)
                .presentationDragIndicator(.visible)
        }
    }
}

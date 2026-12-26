import SwiftUI
import XCTest
@testable import YunTodo

nonisolated final class MacInspectorTagsTests: XCTestCase {
    @MainActor
    func testCustomTagMenuRendersItsAccentColor() throws {
        let tag = "项目"
        let host = NSHostingView(rootView: TagColorMenu(tag: tag).padding(4))
        host.setFrameSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()

        // Check the rendered menu, since a native menu style can drop shapes from its label.
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        let accent = try XCTUnwrap(NSColor(TodoColors.tagAccentColor(for: tag)).usingColorSpace(.sRGB))
        for y in 0..<bitmap.pixelsHigh {
            for x in 0..<bitmap.pixelsWide {
                guard let pixel = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                if pixel.alphaComponent > 0.9,
                   abs(pixel.redComponent - accent.redComponent) < 0.05,
                   abs(pixel.greenComponent - accent.greenComponent) < 0.05,
                   abs(pixel.blueComponent - accent.blueComponent) < 0.05 {
                    return
                }
            }
        }
        XCTFail("The inspector menu for #\(tag) is missing its tag color")
    }

    @MainActor
    func testSuggestionsPreserveOrderAndExcludeSelectedAndDuplicates() {
        let choices = MacInspectorTagsSection.suggestions(
            available: ["Work", "work", " ", "Home", "蓝色类别"],
            excluding: ["HOME", "红色类别"]
        )
        XCTAssertEqual(choices, ["Work"])
    }

    @MainActor
    func testExistingMenuKeepsAllCustomTags() {
        let tags = (1...12).map { "项目\($0)" }
        let choices = MacInspectorTagsSection.suggestions(available: tags, excluding: [])
        XCTAssertEqual(choices, tags)
    }

    @MainActor
    func testColorNamesRemainCustomUnlessTheyExactlyMatchAPreset() {
        let custom = ["红色", "Red", "蓝色项目"]
        let choices = MacInspectorTagsSection.suggestions(
            available: TodoTagHelper.presets + custom, excluding: []
        )
        XCTAssertEqual(choices, custom)
    }
}

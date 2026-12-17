import XCTest
@testable import YunTodo

nonisolated final class MacInspectorTagsTests: XCTestCase {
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

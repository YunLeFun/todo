import SwiftUI
import WidgetKit

@main
struct YunleTodoWidgetsBundle: WidgetBundle {
    var body: some Widget {
        TodoListWidget()
        QuickAddWidget()
        SmartAddWidget()
    }
}

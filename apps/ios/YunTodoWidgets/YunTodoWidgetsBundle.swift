import SwiftUI
import WidgetKit

@main
struct YunTodoWidgetsBundle: WidgetBundle {
    var body: some Widget {
        TodoListWidget()
        QuickAddWidget()
        SmartAddWidget()
    }
}

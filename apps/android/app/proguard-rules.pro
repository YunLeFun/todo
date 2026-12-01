-keep class fun.yunle.todo.TodoApplication { *; }
-keep class fun.yunle.todo.widget.TodoListWidgetReceiver { *; }
-keep class fun.yunle.todo.widget.QuickAddWidgetReceiver { *; }
-keep class fun.yunle.todo.widget.ToggleTaskAction {
    public <init>();
}
-keepclassmembers class * implements androidx.glance.appwidget.action.ActionCallback {
    public <init>();
}

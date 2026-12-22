-keep class fun.yunle.todo.TodoApplication { *; }
-keep class * extends androidx.glance.appwidget.GlanceAppWidget { *; }
-keep class * extends androidx.glance.appwidget.GlanceAppWidgetReceiver { *; }
-keep class fun.yunle.todo.widget.TodoListWidgetReceiver { *; }
-keep class fun.yunle.todo.widget.MyDayWidgetReceiver { *; }
-keep class fun.yunle.todo.widget.QuickAddWidgetReceiver { *; }
-keep class fun.yunle.todo.widget.WidgetDateChangeReceiver { *; }
-keep class fun.yunle.todo.notifications.TodoReminderReceiver { *; }
-keep class fun.yunle.todo.notifications.TodoReminderBootReceiver { *; }
-keep class * implements androidx.glance.appwidget.action.ActionCallback {
    public <init>();
}
-keepclassmembers class * implements androidx.glance.appwidget.action.ActionCallback {
    public <init>();
}
-keep class * extends androidx.room.RoomDatabase {
    public <init>();
}
-keep class androidx.work.impl.WorkDatabase_Impl { *; }
-keep class fun.yunle.todo.data.sync.TodoSyncWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}
-keep class fun.yunle.todo.widget.WidgetRefreshWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}

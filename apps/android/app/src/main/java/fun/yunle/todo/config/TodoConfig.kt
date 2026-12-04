package `fun`.yunle.todo.config

/**
 * Runtime endpoint and OAuth configuration aligned with `@yunlefun/todo` Web and `YunLeFun/api`.
 */
object TodoConfig {
    const val AUTH_ORIGIN = "https://auth.yunle.fun"
    const val API_ORIGIN = "https://todo-api.yunle.fun"
    const val TODO_RESOURCE = "https://todo-api.yunle.fun"
    const val TODO_SCOPES = "openid profile offline_access todos:read todos:write"
    const val CLIENT_ID = "todo-android"
    const val REDIRECT_URI = "fun.yunle.todo:/oauth/callback"
    const val LOCAL_UID = "local"
}

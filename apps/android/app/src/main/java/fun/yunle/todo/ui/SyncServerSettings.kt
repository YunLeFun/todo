package `fun`.yunle.todo.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import `fun`.yunle.todo.config.SyncServer
import `fun`.yunle.todo.config.TodoConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun SyncServerSettings() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var saved by remember { mutableStateOf(SyncServer.saved(context)) }
    var editing by remember { mutableStateOf(false) }
    var draft by remember { mutableStateOf("") }
    var checking by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun save(origin: String?) {
        SyncServer.save(context, origin)
        saved = origin
        editing = false
    }

    Column {
        TextButton(onClick = { draft = saved.orEmpty(); error = null; editing = true }) {
            Text("同步服务 · ${TodoConfig.API_ORIGIN}")
        }
        if (saved != TodoConfig.activeServer) {
            Text("下次启动使用：${saved ?: "默认服务"}。请在系统设置中停止应用后重新打开。", style = MaterialTheme.typography.bodySmall)
            TextButton(onClick = { save(TodoConfig.activeServer) }) { Text("撤销切换") }
        }
    }
    if (editing) {
        AlertDialog(
            onDismissRequest = { if (!checking) editing = false },
            title = { Text("同步服务") },
            text = {
                Column {
                    Text("填写可信的自建服务 HTTPS 地址，留空恢复默认。完全退出并重新打开应用后生效。各服务的数据独立保留，不会自动迁移。")
                    OutlinedTextField(
                        value = draft,
                        onValueChange = { draft = it; error = null },
                        label = { Text("自建服务地址") },
                        placeholder = { Text("https://todo.example.com") },
                        enabled = !checking,
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    if (saved != null) {
                        TextButton(enabled = !checking, onClick = { save(null) }) { Text("恢复默认服务") }
                    }
                }
            },
            confirmButton = {
                TextButton(enabled = !checking && draft != saved.orEmpty(), onClick = {
                    val origin = SyncServer.normalize(draft)
                    when {
                        draft.isBlank() -> save(null)
                        origin == null -> error = "请填写 HTTPS 地址，可带端口，不含路径、账号或参数。"
                        else -> scope.launch {
                            checking = true
                            val valid = withContext(Dispatchers.IO) {
                                runCatching { SyncServer.check(origin) }.getOrDefault(false)
                            }
                            checking = false
                            if (valid) save(origin) else error = "无法确认自建服务，请检查地址、证书和 /health 响应。"
                        }
                    }
                }) { Text(if (checking) "正在检查…" else "检查并保存") }
            },
            dismissButton = {
                TextButton(enabled = !checking, onClick = { editing = false }) { Text("取消") }
            },
        )
    }
}

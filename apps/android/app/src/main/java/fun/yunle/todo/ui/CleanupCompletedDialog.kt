package `fun`.yunle.todo.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary
import `fun`.yunle.todo.data.model.CompletedCleanupPreset
import `fun`.yunle.todo.data.model.TodoEntitlementsSnapshot
import kotlinx.coroutines.launch

@Composable
fun CleanupCompletedDialog(
    isAuthenticated: Boolean,
    entitlements: TodoEntitlementsSnapshot?,
    localCompletedCount: Int,
    onPreview: suspend (CompletedCleanupPreset) -> CompletedCleanupExecutionSummary,
    onExecute: suspend (CompletedCleanupPreset) -> CompletedCleanupExecutionSummary,
    onCleaned: (CompletedCleanupExecutionSummary) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var selectedPreset by remember { mutableStateOf(CompletedCleanupPreset.DAYS_90) }
    var previewSummary by remember { mutableStateOf<CompletedCleanupExecutionSummary?>(null) }
    var isLoadingPreview by remember { mutableStateOf(false) }
    var previewError by remember { mutableStateOf<String?>(null) }
    var isCleaning by remember { mutableStateOf(false) }
    var executeError by remember { mutableStateOf<String?>(null) }
    var requestSeq by remember { mutableIntStateOf(0) }

    LaunchedEffect(selectedPreset, isAuthenticated) {
        val seq = requestSeq + 1
        requestSeq = seq
        isLoadingPreview = true
        previewError = null
        executeError = null
        runCatching { onPreview(selectedPreset) }
            .onSuccess { summary ->
                if (seq == requestSeq) previewSummary = summary
            }
            .onFailure { err ->
                if (seq == requestSeq) {
                    previewSummary = null
                    previewError = err.message ?: "无法获取预计清理数量，请稍后重试"
                }
            }
        if (seq == requestSeq) isLoadingPreview = false
    }

    val canConfirm = !isCleaning && !isLoadingPreview && previewError == null && (previewSummary?.matchedCount ?: 0) > 0

    AlertDialog(
        onDismissRequest = { if (!isCleaning) onDismiss() },
        modifier = Modifier.testTag("cleanup_completed_dialog"),
        title = { Text("清理已完成待办") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.6f),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    val summaryText = if (isAuthenticated && entitlements != null) {
                        val used = entitlements.usage.totalLiveTasks
                        val completed = (used - entitlements.usage.activeTasks).coerceAtLeast(0)
                        val maxText = entitlements.limits.maxTasks?.let { " / $it" } ?: ""
                        "云端已用 $used$maxText 条 · 含已完成 $completed 条"
                    } else {
                        "当前本地分区共有 $localCompletedCount 条已完成待办"
                    }
                    Text(
                        text = summaryText,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    )
                }

                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    CompletedCleanupPreset.entries.forEach { preset ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = !isCleaning) { selectedPreset = preset }
                                .padding(vertical = 4.dp)
                                .testTag("cleanup_preset_${preset.key}"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(
                                selected = selectedPreset == preset,
                                onClick = { if (!isCleaning) selectedPreset = preset },
                                enabled = !isCleaning,
                            )
                            Spacer(Modifier.width(4.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = preset.title,
                                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                )
                                Text(
                                    text = preset.subtitle,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }

                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        when {
                            isLoadingPreview -> Row(verticalAlignment = Alignment.CenterVertically) {
                                CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                                Spacer(Modifier.width(8.dp))
                                Text("正在统计预计清理数量…", style = MaterialTheme.typography.bodySmall)
                            }
                            previewError != null -> Text(
                                text = previewError ?: "",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.error,
                            )
                            previewSummary != null -> {
                                val summary = previewSummary!!
                                val attNote = if (summary.affectedAttachmentCount > 0) {
                                    "，以及 ${summary.affectedAttachmentCount} 个关联图片附件"
                                } else {
                                    ""
                                }
                                Text(
                                    text = "预计清理 ${summary.matchedCount} 条已完成待办$attNote",
                                    style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                                    modifier = Modifier.testTag("cleanup_completed_preview_text"),
                                )
                                if (summary.matchedCount == 0) {
                                    Text(
                                        text = "当前时间范围内没有可清理的已完成待办。",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }

                Text(
                    text = buildString {
                        append(
                            if (isAuthenticated) {
                                "清理结果将同步删除所有设备上的对应记录，且无法撤销。"
                            } else {
                                "将永久删除当前本地分区中符合条件的已完成待办，且无法撤销。"
                            },
                        )
                        append(" 关联图片附件将同步删除并释放共享云盘空间。")
                        append(" 如需留档请先导出 JSON 备份（JSON 备份仅包含任务文本与附件元数据，不包含图片文件本身）。")
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                if (!executeError.isNullOrBlank()) {
                    Text(
                        text = executeError ?: "",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        dismissButton = {
            TextButton(
                onClick = onDismiss,
                enabled = !isCleaning,
            ) {
                Text("取消")
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    if (!canConfirm) return@Button
                    isCleaning = true
                    executeError = null
                    scope.launch {
                        runCatching { onExecute(selectedPreset) }
                            .onSuccess { summary ->
                                isCleaning = false
                                onCleaned(summary)
                                onDismiss()
                            }
                            .onFailure { err ->
                                isCleaning = false
                                executeError = err.message ?: "清理已完成待办失败，请稍后重试"
                            }
                    }
                },
                enabled = canConfirm,
                colors = ButtonDefaults.buttonColors(
                    containerColor = MaterialTheme.colorScheme.error,
                    contentColor = MaterialTheme.colorScheme.onError,
                ),
                modifier = Modifier.testTag("cleanup_completed_confirm_button"),
            ) {
                if (isCleaning) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = MaterialTheme.colorScheme.onError,
                    )
                    Spacer(Modifier.width(6.dp))
                    Text("清理中…")
                } else {
                    Text("确认清理")
                }
            }
        },
    )
}

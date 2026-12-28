package `fun`.yunle.todo.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import `fun`.yunle.support.R as SupportR
import `fun`.yunle.support.SupportAppsSection
import `fun`.yunle.support.SupportSocialSection
import `fun`.yunle.todo.BuildConfig
import `fun`.yunle.todo.R
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.update.AppUpdateAboutSection
import `fun`.yunle.todo.update.AppUpdateController

@Composable
internal fun AboutSheetContent(
    updateManager: AppUpdateController? = null,
    onBack: () -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    var copiedOfficialAccountName by remember { mutableStateOf<String?>(null) }

    BackHandler(onBack = onBack)

    val openExternalUrl: (String) -> Unit = { url ->
        val opened = runCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        }.isSuccess
        if (!opened) Toast.makeText(context, "无法打开链接，请检查浏览器设置。", Toast.LENGTH_SHORT).show()
    }

    val copyWechatAccount: (String) -> Unit = { account ->
        val copied = runCatching {
            val clipboard = requireNotNull(context.getSystemService(ClipboardManager::class.java))
            clipboard.setPrimaryClip(ClipData.newPlainText("微信公众号", account))
        }.isSuccess
        copiedOfficialAccountName = if (copied) account else null
        if (!copied) Toast.makeText(context, "复制失败，请重试。", Toast.LENGTH_SHORT).show()
    }

    val versionText = "v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp)
            .padding(bottom = 28.dp)
            .navigationBarsPadding(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(
                onClick = onBack,
                modifier = Modifier.size(36.dp),
            ) {
                Icon(
                    painter = painterResource(R.drawable.ic_arrow_back),
                    contentDescription = "返回设置",
                    tint = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = "关于",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                modifier = Modifier.padding(start = 4.dp),
            )
            Spacer(modifier = Modifier.weight(1f))
            TextButton(onClick = onDismiss) {
                Text("关闭")
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = "云待办",
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_info),
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(20.dp),
                        )
                        Text(
                            text = "版本",
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            text = versionText,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }

                    AppUpdateAboutSection(controller = updateManager)

                    if (TodoConfig.WEB_ORIGIN.isNotEmpty()) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        AboutActionRow(
                            iconRes = SupportR.drawable.ylf_support_globe,
                            iconTint = MaterialTheme.colorScheme.primary,
                            title = "访问网页版",
                            subtitle = Uri.parse(TodoConfig.WEB_ORIGIN).host ?: TodoConfig.WEB_ORIGIN,
                            trailingRes = SupportR.drawable.ylf_support_open_in_new,
                            onClick = { openExternalUrl(TodoConfig.WEB_ORIGIN) },
                        )
                    }

                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    AboutActionRow(
                        iconRes = SupportR.drawable.ylf_support_globe,
                        iconTint = MaterialTheme.colorScheme.primary,
                        title = "反馈与建议",
                        subtitle = "support.yunle.fun",
                        trailingRes = SupportR.drawable.ylf_support_open_in_new,
                        onClick = { openExternalUrl("https://support.yunle.fun/contact?product=todo&source=todo-android") },
                    )

                    if (TodoConfig.PRIVACY_POLICY_URL.isNotEmpty()) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        AboutActionRow(
                            iconRes = R.drawable.ic_check,
                            iconTint = MaterialTheme.colorScheme.primary,
                            title = "隐私政策",
                            trailingRes = SupportR.drawable.ylf_support_open_in_new,
                            onClick = { openExternalUrl(TodoConfig.PRIVACY_POLICY_URL) },
                        )
                    }
                }
            }
        }

        SupportAppsSection(currentProductId = "todo", onOpenWebsite = openExternalUrl)
        SupportSocialSection(
            onOpenWebsite = openExternalUrl,
            onCopyOfficialAccount = copyWechatAccount,
        )
        copiedOfficialAccountName?.let { name ->
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = MaterialTheme.colorScheme.tertiaryContainer,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    text = "已复制「$name」，可在微信中搜索关注。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onTertiaryContainer,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                )
            }
        }
    }
}

@Composable
private fun AboutActionRow(
    @DrawableRes iconRes: Int,
    iconTint: Color,
    title: String,
    subtitle: String? = null,
    @DrawableRes trailingRes: Int,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(
            painter = painterResource(iconRes),
            contentDescription = null,
            tint = iconTint,
            modifier = Modifier.size(20.dp),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyMedium,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Icon(
            painter = painterResource(trailingRes),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(18.dp),
        )
    }
}

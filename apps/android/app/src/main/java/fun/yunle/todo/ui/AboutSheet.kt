package `fun`.yunle.todo.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.BuildConfig
import `fun`.yunle.todo.R
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.update.AppUpdateManager

internal data class YunleAppCatalogItem(
    val id: String,
    val name: String,
    val subtitle: String,
    val websiteUrl: String,
    val accentColorHex: Long,
)

internal enum class YunleSocialKind {
    WECHAT_OFFICIAL,
    GITHUB,
    X,
    BILIBILI,
    WEBSITE,
}

internal data class YunleSocialItem(
    val id: String,
    val title: String,
    val value: String? = null,
    val url: String? = null,
    val kind: YunleSocialKind,
)

internal object YunleAboutCatalog {
    const val OFFICIAL_WECHAT_ACCOUNT = "云乐坊工作室"

    val defaultApps: List<YunleAppCatalogItem> = listOf(
        YunleAppCatalogItem(
            id = "yunlefun",
            name = "云乐坊",
            subtitle = "云乐坊应用入口与统一账号中心",
            websiteUrl = "https://apps.yunle.fun",
            accentColorHex = 0xFF6366F1,
        ),
        YunleAppCatalogItem(
            id = "cook",
            name = "云食册",
            subtitle = "有什么食材，就做什么菜",
            websiteUrl = "https://cook.yunle.fun",
            accentColorHex = 0xFFF97316,
        ),
        YunleAppCatalogItem(
            id = "life",
            name = "云生",
            subtitle = "把值得记住的生活瞬间做成纪念章",
            websiteUrl = "https://life.yunle.fun",
            accentColorHex = 0xFF3B82F6,
        ),
        YunleAppCatalogItem(
            id = "todo",
            name = "云待办",
            subtitle = "简洁、离线优先的跨端待办工作台",
            websiteUrl = "https://todo.yunle.fun",
            accentColorHex = 0xFF06B6D4,
        ),
    )

    fun apps(excludingId: String? = "todo"): List<YunleAppCatalogItem> {
        val normalized = excludingId?.trim()?.lowercase().orEmpty()
        if (normalized.isEmpty()) return defaultApps
        return defaultApps.filter { it.id.lowercase() != normalized }
    }

    val socialItems: List<YunleSocialItem> = listOf(
        YunleSocialItem(
            id = "wechat",
            title = "微信公众号",
            value = OFFICIAL_WECHAT_ACCOUNT,
            kind = YunleSocialKind.WECHAT_OFFICIAL,
        ),
        YunleSocialItem(
            id = "github",
            title = "GitHub",
            value = "YunLeFun",
            url = "https://github.com/yunlefun",
            kind = YunleSocialKind.GITHUB,
        ),
        YunleSocialItem(
            id = "x",
            title = "X",
            value = "@yunlefun",
            url = "https://x.com/yunlefun",
            kind = YunleSocialKind.X,
        ),
        YunleSocialItem(
            id = "bilibili",
            title = "哔哩哔哩",
            value = OFFICIAL_WECHAT_ACCOUNT,
            url = "https://space.bilibili.com/yunlefun",
            kind = YunleSocialKind.BILIBILI,
        ),
        YunleSocialItem(
            id = "website",
            title = "云乐坊官网",
            url = "https://www.yunle.fun",
            kind = YunleSocialKind.WEBSITE,
        ),
    )
}

@Composable
internal fun AboutSheetContent(
    updateManager: AppUpdateManager? = null,
    onBack: () -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    var copiedOfficialAccountName by remember { mutableStateOf<String?>(null) }
    val updateState = updateManager?.state?.collectAsState()?.value

    BackHandler(onBack = onBack)

    val openExternalUrl: (String) -> Unit = { url ->
        runCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        }
    }

    val copyWechatAccount: (String) -> Unit = { account ->
        runCatching {
            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            clipboard?.setPrimaryClip(ClipData.newPlainText("微信公众号", account))
        }
        copiedOfficialAccountName = account
    }

    val versionText = "v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"
    val works = remember { YunleAboutCatalog.apps(excludingId = "todo") }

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

                    if (updateManager != null && updateState != null) {
                        val available = updateState.availableUpdate
                        val updateSubtitle = when {
                            updateState.checking -> "正在检查更新…"
                            available != null -> "发现新版本 v${available.versionName}，点击查看"
                            !updateState.statusMessage.isNullOrBlank() -> updateState.statusMessage
                            else -> "点击检查新版本"
                        }
                        val updateSubtitleColor = when {
                            available != null && !updateState.checking -> MaterialTheme.colorScheme.primary
                            updateState.statusIsError && !updateState.checking -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                        }
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = !updateState.checking) {
                                    if (available != null) {
                                        updateManager.openAvailableUpdateDialog()
                                    } else {
                                        updateManager.checkForUpdates(manual = true)
                                    }
                                }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_sync),
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(20.dp),
                            )
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = "检查更新",
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                Text(
                                    text = updateSubtitle,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = updateSubtitleColor,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (available != null && !updateState.checking) {
                                Text(
                                    text = "更新",
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                        }

                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    updateManager.setAutomaticCheckEnabled(!updateState.automaticCheckEnabled)
                                }
                                .padding(horizontal = 14.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = "自动检查更新",
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                Text(
                                    text = "每天自动检查一次新版本",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            Switch(
                                checked = updateState.automaticCheckEnabled,
                                onCheckedChange = { enabled ->
                                    updateManager.setAutomaticCheckEnabled(enabled)
                                },
                            )
                        }
                    }

                    if (TodoConfig.WEB_ORIGIN.isNotEmpty()) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        AboutActionRow(
                            iconRes = R.drawable.ic_globe,
                            iconTint = MaterialTheme.colorScheme.primary,
                            title = "访问网页版",
                            subtitle = Uri.parse(TodoConfig.WEB_ORIGIN).host ?: TodoConfig.WEB_ORIGIN,
                            trailingRes = R.drawable.ic_open_in_new,
                            onClick = { openExternalUrl(TodoConfig.WEB_ORIGIN) },
                        )
                    }

                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    AboutActionRow(
                        iconRes = R.drawable.ic_globe,
                        iconTint = MaterialTheme.colorScheme.primary,
                        title = "反馈与建议",
                        subtitle = "support.yunle.fun",
                        trailingRes = R.drawable.ic_open_in_new,
                        onClick = { openExternalUrl("https://support.yunle.fun/contact?product=todo&source=todo-android") },
                    )

                    if (TodoConfig.PRIVACY_POLICY_URL.isNotEmpty()) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        AboutActionRow(
                            iconRes = R.drawable.ic_check,
                            iconTint = MaterialTheme.colorScheme.primary,
                            title = "隐私政策",
                            trailingRes = R.drawable.ic_open_in_new,
                            onClick = { openExternalUrl(TodoConfig.PRIVACY_POLICY_URL) },
                        )
                    }
                }
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = "云乐坊作品",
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
                    works.forEachIndexed { index, app ->
                        if (index > 0) {
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { openExternalUrl(app.websiteUrl) }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(30.dp)
                                    .clip(CircleShape)
                                    .background(Color(app.accentColorHex).copy(alpha = 0.16f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = app.name.take(1),
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = Color(app.accentColorHex),
                                )
                            }
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = app.name,
                                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                )
                                Text(
                                    text = app.subtitle,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Icon(
                                painter = painterResource(R.drawable.ic_open_in_new),
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = "社交媒体",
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
                    YunleAboutCatalog.socialItems.forEachIndexed { index, item ->
                        if (index > 0) {
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        }
                        val (iconRes, iconTint) = when (item.kind) {
                            YunleSocialKind.WECHAT_OFFICIAL -> R.drawable.ic_social_wechat to Color(0xFF07C160)
                            YunleSocialKind.GITHUB -> R.drawable.ic_social_github to MaterialTheme.colorScheme.onSurface
                            YunleSocialKind.X -> R.drawable.ic_social_x to MaterialTheme.colorScheme.onSurface
                            YunleSocialKind.BILIBILI -> R.drawable.ic_social_bilibili to Color(0xFFFB7299)
                            YunleSocialKind.WEBSITE -> R.drawable.ic_globe to MaterialTheme.colorScheme.primary
                        }
                        val trailingRes = if (item.kind == YunleSocialKind.WECHAT_OFFICIAL) {
                            R.drawable.ic_copy
                        } else {
                            R.drawable.ic_open_in_new
                        }
                        AboutActionRow(
                            iconRes = iconRes,
                            iconTint = iconTint,
                            title = item.title,
                            value = item.value,
                            trailingRes = trailingRes,
                            onClick = {
                                if (item.kind == YunleSocialKind.WECHAT_OFFICIAL) {
                                    copyWechatAccount(item.value ?: YunleAboutCatalog.OFFICIAL_WECHAT_ACCOUNT)
                                } else if (!item.url.isNullOrBlank()) {
                                    openExternalUrl(item.url)
                                }
                            },
                        )
                    }
                }
            }

            if (copiedOfficialAccountName != null) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = Color(0xFF10B981).copy(alpha = 0.12f),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = "已复制「${copiedOfficialAccountName}」，可在微信中搜索关注。",
                        style = MaterialTheme.typography.bodySmall,
                        color = Color(0xFF047857),
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    )
                }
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
    value: String? = null,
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
        if (!value.isNullOrBlank()) {
            Text(
                text = value,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Icon(
            painter = painterResource(trailingRes),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(18.dp),
        )
    }
}

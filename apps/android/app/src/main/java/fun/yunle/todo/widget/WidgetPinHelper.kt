package `fun`.yunle.todo.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import kotlinx.coroutines.delay

enum class WidgetPinTone {
    INFO,
    SUCCESS,
    WARNING,
}

data class WidgetPinFeedback(
    val title: String,
    val detail: String? = null,
    val tone: WidgetPinTone = WidgetPinTone.INFO,
    val showPermissionSettingsAction: Boolean = false,
    val retryWidgetLabel: String? = null,
    val retryProviderClass: Class<*>? = null,
)

enum class WidgetPinLaunchResult {
    LAUNCHED,
    UNSUPPORTED,
}

private val XIAOMI_FAMILY_IDENTIFIERS = setOf("xiaomi", "redmi", "poco", "blackshark")

internal fun isXiaomiFamilyDevice(
    manufacturer: String = Build.MANUFACTURER.orEmpty(),
    brand: String = Build.BRAND.orEmpty(),
): Boolean {
    val normalizedManufacturer = manufacturer.trim().lowercase()
    val normalizedBrand = brand.trim().lowercase()
    return normalizedManufacturer in XIAOMI_FAMILY_IDENTIFIERS ||
        normalizedBrand in XIAOMI_FAMILY_IDENTIFIERS
}

internal fun buildRequestingPinFeedback(widgetLabel: String): WidgetPinFeedback =
    WidgetPinFeedback(
        title = "正在唤起「$widgetLabel」添加窗口…",
        detail = "如果长时间未弹出，请检查系统的「桌面快捷方式」权限。",
        tone = WidgetPinTone.INFO,
    )

internal fun buildDialogShownPinFeedback(widgetLabel: String): WidgetPinFeedback =
    WidgetPinFeedback(
        title = "已发起添加「$widgetLabel」",
        detail = "请在系统弹窗中确认添加到桌面。",
        tone = WidgetPinTone.INFO,
    )

internal fun buildAddedPinFeedback(widgetLabel: String): WidgetPinFeedback =
    WidgetPinFeedback(
        title = "已将「$widgetLabel」添加到桌面",
        detail = "可回到桌面调整位置与大小，或点击小部件右上角图标配置外观。",
        tone = WidgetPinTone.SUCCESS,
    )

internal fun buildBlockedPinFeedback(
    widgetLabel: String,
    providerClass: Class<*>,
    isXiaomiFamily: Boolean = isXiaomiFamilyDevice(),
): WidgetPinFeedback = WidgetPinFeedback(
    title = "未能弹出「$widgetLabel」添加窗口，可能被系统权限拦截",
    detail = if (isXiaomiFamily) {
        "小米 / 澎湃 OS 需在「权限管理 / 其他权限 → 桌面快捷方式」中设为「始终允许」后重试；也可回到桌面双指捏合 → 添加小部件 → 在「安卓小部件」中找到「云待办」手动添加。"
    } else {
        "请在「应用信息 → 权限管理」中开启「桌面快捷方式」权限后重试；也可在桌面长按空白处或双指捏合 → 添加小部件 → 搜索「云待办」手动添加。"
    },
    tone = WidgetPinTone.WARNING,
    showPermissionSettingsAction = true,
    retryWidgetLabel = widgetLabel,
    retryProviderClass = providerClass,
)

internal fun buildNotConfirmedPinFeedback(
    widgetLabel: String,
    providerClass: Class<*>,
    isXiaomiFamily: Boolean = isXiaomiFamilyDevice(),
): WidgetPinFeedback = WidgetPinFeedback(
    title = "未检测到「$widgetLabel」添加到桌面",
    detail = if (isXiaomiFamily) {
        "如果刚才取消了弹窗可点击重试；若系统确认后仍未出现，请检查「桌面快捷方式」权限或从桌面「安卓小部件」手动添加。"
    } else {
        "如果刚才取消了弹窗可点击重试；若系统确认后仍未出现，请检查「桌面快捷方式」权限或从桌面手动添加。"
    },
    tone = WidgetPinTone.INFO,
    showPermissionSettingsAction = true,
    retryWidgetLabel = widgetLabel,
    retryProviderClass = providerClass,
)

internal fun buildUnsupportedPinFeedback(
    widgetLabel: String,
    isXiaomiFamily: Boolean = isXiaomiFamilyDevice(),
): WidgetPinFeedback = WidgetPinFeedback(
    title = "当前桌面不支持一键添加「$widgetLabel」",
    detail = if (isXiaomiFamily) {
        "请回到桌面双指捏合 → 添加小部件 → 在「安卓小部件」中找到「云待办」手动添加。"
    } else {
        "请在桌面长按空白处或双指捏合 → 添加小部件 → 搜索「云待办」手动添加。"
    },
    tone = WidgetPinTone.WARNING,
    showPermissionSettingsAction = false,
)

internal fun getBoundWidgetIds(context: Context, providerClass: Class<*>): Set<Int> =
    runCatching {
        AppWidgetManager.getInstance(context)
            .getAppWidgetIds(ComponentName(context, providerClass))
            .toSet()
    }.getOrDefault(emptySet())

internal fun launchSystemPinWidgetRequest(
    context: Context,
    providerClass: Class<*>,
): WidgetPinLaunchResult {
    val manager = AppWidgetManager.getInstance(context)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.isRequestPinAppWidgetSupported) {
        val launched = runCatching {
            manager.requestPinAppWidget(ComponentName(context, providerClass), null, null)
        }.getOrDefault(false)
        if (launched) {
            return WidgetPinLaunchResult.LAUNCHED
        }
    }
    return WidgetPinLaunchResult.UNSUPPORTED
}

internal suspend fun monitorPinWidgetOutcome(
    widgetLabel: String,
    providerClass: Class<*>,
    beforeIds: Set<Int>,
    readCurrentIds: () -> Set<Int>,
    isHostForegroundFocused: () -> Boolean,
    onFeedback: (WidgetPinFeedback) -> Unit,
    isXiaomiFamily: Boolean = isXiaomiFamilyDevice(),
    dialogTimeoutMs: Long = 1_500L,
    pollIntervalMs: Long = 100L,
    postReturnGraceMs: Long = 800L,
    maxDialogWaitMs: Long = 60_000L,
) {
    onFeedback(buildRequestingPinFeedback(widgetLabel))

    var dialogAppeared = false
    var waitedMs = 0L
    while (waitedMs <= dialogTimeoutMs) {
        if ((readCurrentIds() - beforeIds).isNotEmpty()) {
            onFeedback(buildAddedPinFeedback(widgetLabel))
            return
        }
        if (!isHostForegroundFocused()) {
            dialogAppeared = true
            onFeedback(buildDialogShownPinFeedback(widgetLabel))
            break
        }
        if (waitedMs >= dialogTimeoutMs) {
            break
        }
        val step = minOf(pollIntervalMs, dialogTimeoutMs - waitedMs)
        delay(step)
        waitedMs += step
    }

    if (!dialogAppeared) {
        if ((readCurrentIds() - beforeIds).isNotEmpty()) {
            onFeedback(buildAddedPinFeedback(widgetLabel))
        } else {
            onFeedback(buildBlockedPinFeedback(widgetLabel, providerClass, isXiaomiFamily))
        }
        return
    }

    var dialogWaitMs = 0L
    while (dialogWaitMs < maxDialogWaitMs) {
        if ((readCurrentIds() - beforeIds).isNotEmpty()) {
            onFeedback(buildAddedPinFeedback(widgetLabel))
            return
        }
        if (isHostForegroundFocused()) {
            break
        }
        delay(pollIntervalMs)
        dialogWaitMs += pollIntervalMs
    }

    if ((readCurrentIds() - beforeIds).isNotEmpty()) {
        onFeedback(buildAddedPinFeedback(widgetLabel))
        return
    }

    var graceWaitedMs = 0L
    while (graceWaitedMs < postReturnGraceMs) {
        val step = minOf(pollIntervalMs, postReturnGraceMs - graceWaitedMs)
        delay(step)
        graceWaitedMs += step
        if ((readCurrentIds() - beforeIds).isNotEmpty()) {
            onFeedback(buildAddedPinFeedback(widgetLabel))
            return
        }
    }

    onFeedback(buildNotConfirmedPinFeedback(widgetLabel, providerClass, isXiaomiFamily))
}

internal fun openWidgetPermissionSettings(context: Context) {
    val addNewTaskFlag = context !is Activity
    if (isXiaomiFamilyDevice()) {
        val miuiIntent = Intent("miui.intent.action.APP_PERM_EDITOR").apply {
            putExtra("extra_pkgname", context.packageName)
            if (addNewTaskFlag) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        val openedMiui = runCatching {
            context.startActivity(miuiIntent)
        }.isSuccess
        if (openedMiui) {
            return
        }
    }
    val fallbackIntent = Intent(
        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        Uri.fromParts("package", context.packageName, null),
    ).apply {
        if (addNewTaskFlag) {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }
    runCatching {
        context.startActivity(fallbackIntent)
    }
}

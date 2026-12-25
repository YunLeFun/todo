package `fun`.yunle.todo.widget

import androidx.annotation.DrawableRes
import androidx.compose.ui.graphics.Color
import androidx.glance.color.ColorProvider as DayNightColorProvider
import androidx.glance.unit.ColorProvider
import androidx.glance.unit.ColorProvider as FixedColorProvider
import `fun`.yunle.todo.R

data class WidgetPalette(
    val surface: ColorProvider,
    val surfaceVariant: ColorProvider,
    val onSurface: ColorProvider,
    val onSurfaceVariant: ColorProvider,
    val cardBorder: ColorProvider,
    val headerDivider: ColorProvider,
    val divider: ColorProvider,
    val checkboxStroke: ColorProvider,
    val starOutline: ColorProvider,
    val headerButtonBg: ColorProvider,
    val sectionHeaderSurface: ColorProvider,
    val primary: ColorProvider,
    val onPrimary: ColorProvider,
    val error: ColorProvider,
    val importantAmber: ColorProvider,
    val headerAccent: ColorProvider,
    val onHeaderAccent: ColorProvider,
    val headerSubtle: ColorProvider,
)

private val LightSurface = Color(0xFFFFFFFF)
private val DarkSurface = Color(0xFF1C1F24)
private val LightSurfaceVariant = Color(0xFFF1F5F9)
private val DarkSurfaceVariant = Color(0xFF282A2F)
private val LightSectionHeaderSurface = Color(0xFFF8FAFC)
private val DarkSectionHeaderSurface = Color(0xFF242830)
private val LightOnSurface = Color(0xFF0F172A)
private val DarkOnSurface = Color(0xFFE2E2E9)
private val LightOnSurfaceVariant = Color(0xFF64748B)
private val DarkOnSurfaceVariant = Color(0xFFC4C6D0)
private val LightCardBorder = Color(0x260F172A)
private val DarkCardBorder = Color(0x2EFFFFFF)
private val LightHeaderDivider = Color(0x1F0F172A)
private val DarkHeaderDivider = Color(0x29FFFFFF)
private val LightDivider = Color(0x220F172A)
private val DarkDivider = Color(0x24FFFFFF)
private val LightCheckboxStroke = Color(0xFF64748B)
private val DarkCheckboxStroke = Color(0xFF9CA3AF)
private val LightStarOutline = Color(0xFF94A3B8)
private val DarkStarOutline = Color(0xFF6B7280)
private val HeaderButtonBgColor = Color(0x2EFFFFFF)
private val LightPrimary = Color(0xFF2563EB)
private val DarkPrimary = Color(0xFFA8C7FA)
private val LightOnPrimary = Color(0xFFFFFFFF)
private val DarkOnPrimary = Color(0xFF062E6F)
private val LightError = Color(0xFFDC2626)
private val DarkError = Color(0xFFF2B8B5)
private val ImportantAmberColor = Color(0xFFF59E0B)
private val PlannedLightColor = Color(0xFF0284C7)
private val PlannedDarkColor = Color(0xFF38BDF8)
private val AllLightColor = Color(0xFF475569)
private val AllDarkColor = Color(0xFFBEC6DC)

private fun themedColor(
    themeMode: WidgetThemeMode,
    light: Color,
    dark: Color,
): ColorProvider = when (themeMode) {
    WidgetThemeMode.LIGHT -> FixedColorProvider(light)
    WidgetThemeMode.DARK -> FixedColorProvider(dark)
    WidgetThemeMode.SYSTEM -> DayNightColorProvider(day = light, night = dark)
}

fun resolveWidgetPalette(
    themeMode: WidgetThemeMode,
    opacity: WidgetOpacity,
    accentPreset: MyDayAccentPreset = MyDayAccentPreset.BLUE,
): WidgetPalette {
    val alpha = opacity.alpha
    val headerAlpha = maxOf(alpha, 0.88f)
    return WidgetPalette(
        surface = themedColor(themeMode, LightSurface.copy(alpha = alpha), DarkSurface.copy(alpha = alpha)),
        surfaceVariant = themedColor(
            themeMode,
            LightSurfaceVariant.copy(alpha = alpha),
            DarkSurfaceVariant.copy(alpha = alpha),
        ),
        onSurface = themedColor(themeMode, LightOnSurface, DarkOnSurface),
        onSurfaceVariant = themedColor(themeMode, LightOnSurfaceVariant, DarkOnSurfaceVariant),
        cardBorder = themedColor(themeMode, LightCardBorder, DarkCardBorder),
        headerDivider = themedColor(themeMode, LightHeaderDivider, DarkHeaderDivider),
        divider = themedColor(themeMode, LightDivider, DarkDivider),
        checkboxStroke = themedColor(themeMode, LightCheckboxStroke, DarkCheckboxStroke),
        starOutline = themedColor(themeMode, LightStarOutline, DarkStarOutline),
        headerButtonBg = FixedColorProvider(HeaderButtonBgColor),
        sectionHeaderSurface = themedColor(
            themeMode,
            LightSectionHeaderSurface.copy(alpha = alpha),
            DarkSectionHeaderSurface.copy(alpha = alpha),
        ),
        primary = themedColor(themeMode, LightPrimary, DarkPrimary),
        onPrimary = themedColor(themeMode, LightOnPrimary, DarkOnPrimary),
        error = themedColor(themeMode, LightError, DarkError),
        importantAmber = FixedColorProvider(ImportantAmberColor),
        headerAccent = themedColor(
            themeMode,
            Color(accentPreset.lightHex).copy(alpha = headerAlpha),
            Color(accentPreset.darkHex).copy(alpha = headerAlpha),
        ),
        onHeaderAccent = FixedColorProvider(Color.White),
        headerSubtle = FixedColorProvider(Color.White.copy(alpha = 0.85f)),
    )
}

fun resolveFilterHeaderHex(filterKey: String): Pair<Long, Long> = when {
    filterKey == "important" -> 0xFFC4314BL to 0xFF9F1239L
    filterKey == "planned" -> 0xFF0E7C7BL to 0xFF0F6B6AL
    filterKey == "all" -> 0xFF4F55B8L to 0xFF3E4499L
    else -> 0xFF2563EBL to 0xFF1D4ED8L
}

fun resolveFilterHeaderColor(
    filterKey: String,
    themeMode: WidgetThemeMode,
    opacity: WidgetOpacity,
): ColorProvider {
    val (lightHex, darkHex) = resolveFilterHeaderHex(filterKey)
    val headerAlpha = maxOf(opacity.alpha, 0.88f)
    return themedColor(
        themeMode,
        Color(lightHex).copy(alpha = headerAlpha),
        Color(darkHex).copy(alpha = headerAlpha),
    )
}

@DrawableRes
fun resolveFilterIconRes(filterKey: String): Int = when {
    filterKey == "today" -> R.drawable.ic_today
    filterKey == "important" -> R.drawable.ic_star
    filterKey == "planned" -> R.drawable.ic_planned
    filterKey == "inbox" -> R.drawable.ic_inbox
    filterKey == "all" -> R.drawable.ic_checklist
    else -> R.drawable.ic_list
}

fun resolveFilterAccent(
    filterKey: String,
    themeMode: WidgetThemeMode,
): ColorProvider = when {
    filterKey == "important" -> FixedColorProvider(ImportantAmberColor)
    filterKey == "planned" -> themedColor(themeMode, PlannedLightColor, PlannedDarkColor)
    filterKey == "all" -> themedColor(themeMode, AllLightColor, AllDarkColor)
    else -> themedColor(themeMode, LightPrimary, DarkPrimary)
}

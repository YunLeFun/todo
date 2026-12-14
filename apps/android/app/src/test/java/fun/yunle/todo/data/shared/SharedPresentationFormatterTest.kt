package `fun`.yunle.todo.data.shared

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class SharedPresentationFormatterTest {
    @Test
    fun `formats iso expiry strings across days hours soon and expired`() {
        val zone = ZoneId.of("Asia/Shanghai")
        val now = Instant.parse("2026-12-14T07:05:37Z") // 15:05:37+08:00

        assertEquals(
            "12月21日 15:05",
            SharedPresentationFormatter.formatExpiryShort("2026-12-21T15:05:37.514+08:00", now = now, zoneId = zone),
        )
        assertEquals(
            "剩余 7 天 · 12月21日 15:05 到期",
            SharedPresentationFormatter.formatExpiryDetail("2026-12-21T15:05:37.514+08:00", now = now, zoneId = zone),
        )
        assertEquals(
            "剩余 13 小时 · 12月15日 04:05 到期",
            SharedPresentationFormatter.formatExpiryDetail("2026-12-14T20:05:37Z", now = now, zoneId = zone),
        )
        assertEquals(
            "即将过期（不足 1 小时）",
            SharedPresentationFormatter.formatExpiryDetail("2026-12-14T15:30:00+08:00", now = now, zoneId = zone),
        )
        assertEquals(
            "已过期",
            SharedPresentationFormatter.formatExpiryDetail("2026-12-14T14:00:00+08:00", now = now, zoneId = zone),
        )
    }

    @Test
    fun `compacts invite urls and resolves deterministic avatar metadata`() {
        assertEquals(
            "todo.yunle.fun/join#token=8Gn0…QGHC",
            SharedPresentationFormatter.compactInviteUrl("https://todo.yunle.fun/join#token=8Gn0fOzSRtVngHWf65LyWikNO6mlQGHC"),
        )
        assertEquals("云", SharedPresentationFormatter.avatarInitial("云游君", "u-1"))
        assertEquals("A", SharedPresentationFormatter.avatarInitial("  ", "abc123"))

        val idx1 = SharedPresentationFormatter.avatarToneIndex("owner-uid", "Alice")
        val idx2 = SharedPresentationFormatter.avatarToneIndex("owner-uid", "Alice")
        assertEquals(idx1, idx2)
        assertTrue(idx1 in 0..5)
    }
}

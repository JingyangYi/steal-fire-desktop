package cn.stealfire.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class NoticesTest {
    private val a = "b7edbb07-159f-4f71-aa00-10b55b2b014a"
    private val b = "0ab2ba8a-76c5-4cf4-a55b-a8f528a67c66"
    private fun done(id: String, at: Long) = Notice(id, "t", "done", at)

    @Test fun readsTheAnswerOfTheServer() {
        val x = parseAnswer("""{"tag":"c76c","count":1,"items":[{"id":"$a","title":"清理 \"大\" 文件","kind":"question","at":1798024042368}]}""")
        assertEquals("c76c", x.tag)
        assertEquals(listOf(Notice(a, "清理 \"大\" 文件", "question", 1798024042368)), x.items)
    }

    @Test fun refusesAnythingElse() {
        for (bad in listOf("<html>", "{}", """{"tag":"a","items":[{"id":"');alert(1)//","title":"","kind":"done","at":1}]}""")) assertThrows(Exception::class.java) { parseAnswer(bad) }
    }

    @Test fun tellsEachReplyOnce() {
        val first = nextStep(null, listOf(done(a, 1)), false)
        assertEquals(emptyList<Notice>(), first.show)
        val second = nextStep(first.known, listOf(done(b, 5), done(a, 1)), false)
        assertEquals(listOf(done(b, 5)), second.show)
        assertEquals(emptyList<Notice>(), nextStep(second.known, listOf(done(b, 5), done(a, 1)), false).show)
        assertEquals(listOf(done(a, 9)), nextStep(second.known, listOf(done(a, 9)), false).show) // a later reply in the same conversation
    }

    @Test fun staysSilentWhileThePageIsOnTheScreen() {
        val step = nextStep(emptySet(), listOf(done(a, 1)), true)
        assertEquals(emptyList<Notice>(), step.show)
        assertEquals(emptyList<Notice>(), nextStep(step.known, listOf(done(a, 1)), false).show)
    }

    @Test fun takesOnlyTheLoginCookie() {
        assertEquals("sf_session=1.x", loginOf("theme=neon; sf_session=1.x; other=2"))
        assertNull(loginOf("theme=neon")); assertNull(loginOf(null)); assertNull(loginOf("sf_session="))
    }

    @Test fun waitsLongerAfterEveryFailure() = assertEquals(listOf(2000L, 4000L, 256_000L, 300_000L, 300_000L), listOf(1, 2, 8, 9, 40).map(::pauseAfter))
}

package app.diddy.matrix

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class XPostTest {
    private val id = "2129500561070526734"

    @Test fun recognizesOnlyStatusLinksOnKnownHosts() {
        assertEquals(id, XPost.idIn("https://x.com/studio/status/$id?s=20"))
        assertEquals(id, XPost.idIn("https://twitter.com/i/web/status/$id"))
        assertEquals(id, XPost.idIn("https://fxtwitter.com/studio/status/$id/video/1"))
        assertNull(XPost.idIn("https://x.com.example/studio/status/$id"))
    }

    @Test fun retainsQuotedMediaAndRejectsOtherOrigins() {
        val json = """
            {"code":200,"tweet":{"id":"$id","text":"First line\nSecond line","author":{"screen_name":"studio"},
            "media":{"photos":[{"type":"photo","url":"https://pbs.twimg.com/media/frame.jpg","altText":"A greenhouse"},
            {"type":"photo","url":"https://pbs.twimg.com.example/image.jpg"}]},
            "quote":{"id":"124","text":"The original clip","author":{"screen_name":"garden"},
            "media":{"all":[{"type":"video","url":"https://video.twimg.com/clip.mp4"}]}}}}
        """.trimIndent()
        val post = requireNotNull(XPost.parse(json, id))
        assertEquals("First line\nSecond line", post.content.text)
        assertEquals("A greenhouse", post.content.media.single().alt)
        assertTrue(post.quote?.media?.single()?.video == true)
        assertNull(XPost.parse(json, "125"))
    }
}

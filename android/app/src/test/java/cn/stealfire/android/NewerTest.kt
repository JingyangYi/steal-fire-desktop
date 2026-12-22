package cn.stealfire.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NewerTest {
    @Test fun ordersVersions() {
        assertTrue(newer("0.3.0", "0.2.2"))
        assertTrue(newer("0.10.0", "0.9.9"))
        assertTrue(newer("0.3.0", "0.3.0-dev"))
        assertFalse(newer("0.3.0", "0.3.0"))
        assertFalse(newer("0.2.9", "0.3.0"))
        assertFalse(newer("0.3.0-beta.1", "0.3.0"))
    }
}

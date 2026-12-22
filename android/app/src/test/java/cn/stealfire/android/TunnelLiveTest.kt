package cn.stealfire.android

import com.jcraft.jsch.ChannelExec
import com.jcraft.jsch.JSch
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** Runs only with SF_LIVE=<host>:<port>:<user> set: connects to a real server with the key in build/live-key. Prints what happened. */
class TunnelLiveTest {
    @Test fun live() {
        val target = System.getenv("SF_LIVE"); assumeTrue(target != null)
        val (host, port, user) = target!!.split(":")
        val dir = File("build/live-key").apply { mkdirs() }
        JSch.setLogger(object : com.jcraft.jsch.Logger { override fun isEnabled(level: Int) = level >= com.jcraft.jsch.Logger.INFO; override fun log(level: Int, message: String) = println("JSCH $message") })
        val key = PhoneKey(dir).apply { ensure("stealfire-android-test") }
        println("PUBLIC ${key.publicKey}")
        var known: String? = null
        val states = LinkedBlockingQueue<TunnelState>()
        val t = Tunnel(Server(host, port.toInt(), user), key, { known }, { known = it; println("HOSTKEY $it") }, { states.add(it) })
        t.start()
        var last: TunnelState? = null
        val until = System.currentTimeMillis() + 40_000
        while (System.currentTimeMillis() < until) {
            val s = states.poll(1, TimeUnit.SECONDS) ?: continue
            if (s != TunnelState.Connecting) { last = s; break }
        }
        println("STATE $last")
        if (last == TunnelState.Ready) {
            val c = URL("http://127.0.0.1:$LOCAL_PORT/login").openConnection() as HttpURLConnection
            println("LOGIN PAGE ${c.responseCode} ${c.inputStream.bufferedReader().readText().contains("Steal Fire", true)}")
            // the same key must not run commands on the server
            val jsch = JSch(); jsch.addIdentity("k", key.privateBytes(), key.publicBytes(), null)
            val s = jsch.getSession(user, host, port.toInt()); s.setConfig("StrictHostKeyChecking", "no"); s.connect(15_000)
            val exec = s.openChannel("exec") as ChannelExec; exec.setCommand("echo SHELL-OPEN"); val out = exec.inputStream; exec.connect(10_000)
            val text = out.bufferedReader().readText(); while (!exec.isClosed) Thread.sleep(100)
            println("EXEC exit=${exec.exitStatus} output=[${text.trim()}]")
            val other = runCatching { s.setPortForwardingL("127.0.0.1", 18899, "127.0.0.1", 22); (URL("http://127.0.0.1:18899/").openConnection() as HttpURLConnection).apply { connectTimeout = 5000; readTimeout = 5000 }.responseCode }
            println("OTHER PORT ${other.exceptionOrNull()?.javaClass?.simpleName ?: other.getOrNull()}")
            s.disconnect()
        }
        t.stop()
    }
}

package cn.stealfire.android

import com.jcraft.jsch.JSch
import com.jcraft.jsch.JSchException
import com.jcraft.jsch.Session
import org.bouncycastle.crypto.generators.Ed25519KeyPairGenerator
import org.bouncycastle.crypto.params.Ed25519KeyGenerationParameters
import org.bouncycastle.crypto.util.OpenSSHPrivateKeyUtil
import org.bouncycastle.crypto.util.OpenSSHPublicKeyUtil
import java.io.File
import java.security.SecureRandom
import java.util.Base64

/** Where the page is opened on the phone: the forwarded port of the Steal Fire server. A fixed port keeps the login cookie. */
const val LOCAL_PORT = 18890
const val REMOTE_PORT = 18888

/** The key of this phone. The private part stays in the app's own files; the user hands the public part to the server. */
class PhoneKey(dir: File) {
    private val privateFile = File(dir, "id_ed25519")
    private val publicFile = File(dir, "id_ed25519.pub")

    init { useBouncyCastle() }

    fun ensure(comment: String) {
        if (privateFile.exists() && publicFile.exists()) return
        // JSch reads Ed25519 keys in the OpenSSH format but cannot write them, so Bouncy Castle makes and writes the key.
        val gen = Ed25519KeyPairGenerator().apply { init(Ed25519KeyGenerationParameters(SecureRandom())) }.generateKeyPair()
        val blob = Base64.getMimeEncoder(70, "\n".toByteArray()).encodeToString(OpenSSHPrivateKeyUtil.encodePrivateKey(gen.private))
        val prv = "-----BEGIN OPENSSH PRIVATE KEY-----\n$blob\n-----END OPENSSH PRIVATE KEY-----\n".toByteArray()
        val pub = "ssh-ed25519 ${Base64.getEncoder().encodeToString(OpenSSHPublicKeyUtil.encodePublicKey(gen.public))} $comment\n".toByteArray()
        File(privateFile.path + ".part").apply { writeBytes(prv); renameTo(privateFile) }
        File(publicFile.path + ".part").apply { writeBytes(pub); renameTo(publicFile) }
    }

    val publicKey: String get() = publicFile.readText().trim()
    fun privateBytes(): ByteArray = privateFile.readBytes()
    fun publicBytes(): ByteArray = publicFile.readBytes()

    companion object {
        /** Android has no Ed25519 in its Java library, so JSch uses Bouncy Castle for it. */
        fun useBouncyCastle() {
            JSch.setConfig("keypairgen.eddsa", "com.jcraft.jsch.bc.KeyPairGenEdDSA")
            JSch.setConfig("keypairgen_fromprivate.eddsa", "com.jcraft.jsch.bc.KeyPairGenEdDSA")
            JSch.setConfig("ssh-ed25519", "com.jcraft.jsch.bc.SignatureEd25519")
            JSch.setConfig("ssh-ed448", "com.jcraft.jsch.bc.SignatureEd448")
        }
    }
}

data class Server(val host: String, val port: Int, val user: String)

sealed class TunnelState {
    object Connecting : TunnelState()
    object Ready : TunnelState()
    /** The server refused the key: it is not (yet) in authorized_keys. */
    object KeyRefused : TunnelState()
    /** The server shows another host key than the first time. Nothing is sent until the user agrees. */
    data class HostChanged(val seen: String, val known: String) : TunnelState()
    data class Failed(val reason: String) : TunnelState()
}

/**
 * Keeps one SSH connection with a port forward 127.0.0.1:[LOCAL_PORT] -> server 127.0.0.1:[REMOTE_PORT] alive, and connects again when it breaks.
 * [knownHost] is the fingerprint seen on the first connection; [remember] stores a new one.
 */
class Tunnel(
    private val server: Server,
    private val key: PhoneKey,
    private val knownHost: () -> String?,
    private val remember: (String) -> Unit,
    private val onState: (TunnelState) -> Unit,
) {
    @Volatile private var stopped = false
    @Volatile private var session: Session? = null
    private val wake = Object()
    private val thread = Thread({ run() }, "ssh-tunnel")

    fun start() = thread.start()

    fun stop() {
        stopped = true
        session?.disconnect()
        synchronized(wake) { wake.notifyAll() }
    }

    /** Tries again at once, for example when the app comes back to the screen. */
    fun poke() = synchronized(wake) { wake.notifyAll() }

    val connected: Boolean get() = session?.isConnected == true

    private fun run() {
        var pause = 1000L
        while (!stopped) {
            onState(TunnelState.Connecting)
            val result = try {
                open()
                pause = 1000L
                onState(TunnelState.Ready)
                while (!stopped && session?.isConnected == true) synchronized(wake) { wake.wait(1000) }
                null
            } catch (e: HostKeyChanged) {
                TunnelState.HostChanged(e.seen, e.known)
            } catch (e: JSchException) {
                if (e.message?.contains("Auth fail", ignoreCase = true) == true || e.message?.contains("Auth cancel", ignoreCase = true) == true) TunnelState.KeyRefused
                else TunnelState.Failed(describe(e))
            } catch (e: Exception) {
                TunnelState.Failed(describe(e))
            } finally {
                session?.disconnect()
                session = null
            }
            if (stopped) break
            if (result != null) onState(result)
            if (result is TunnelState.HostChanged) { stopped = true; break } // waits for the user
            synchronized(wake) { wake.wait(pause) }
            pause = (pause * 2).coerceAtMost(if (result is TunnelState.KeyRefused) 5000L else 15000L)
        }
    }

    private fun open() {
        val jsch = JSch()
        jsch.addIdentity("stealfire-phone", key.privateBytes(), key.publicBytes(), null)
        val s = jsch.getSession(server.user, server.host, server.port)
        s.setConfig("StrictHostKeyChecking", "no") // checked below by fingerprint, before anything is forwarded
        s.setConfig("PreferredAuthentications", "publickey")
        s.serverAliveInterval = 10_000
        s.serverAliveCountMax = 3
        session = s
        s.connect(15_000)
        val seen = s.hostKey.getFingerPrint(jsch)
        val known = knownHost()
        if (known == null) remember(seen) else if (known != seen) throw HostKeyChanged(seen, known)
        s.setPortForwardingL("127.0.0.1", LOCAL_PORT, "127.0.0.1", REMOTE_PORT)
    }

    private class HostKeyChanged(val seen: String, val known: String) : Exception("host key changed")

    companion object {
        fun describe(e: Throwable): String {
            val cause = generateSequence(e) { it.cause }.last()
            val text = cause.message ?: cause.javaClass.simpleName
            return when {
                cause is java.net.UnknownHostException -> "找不到服务器地址：$text"
                cause is java.net.SocketTimeoutException || text.contains("timeout", true) -> "连接服务器超时"
                cause is java.net.ConnectException -> "服务器拒绝连接：$text"
                text.contains("PortForwardingL", true) || text.contains("bind", true) -> "手机上的端口 $LOCAL_PORT 被占用：$text"
                else -> text
            }
        }
    }
}

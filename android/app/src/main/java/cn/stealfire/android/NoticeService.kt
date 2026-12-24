package cn.stealfire.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

private const val TAG = "StealFireNotices"
private const val WAIT = 80 // seconds the server may keep a question open; the web address gives up after 100
private const val WATCH_EVERY = 10 * 60_000L
private const val ACTION_WATCH = "cn.stealfire.android.WATCH"
private const val HERE = 1 // the notice that Android wants while the app waits in the background

/**
 * Tells the phone when a reply has ended. It asks the server through the web address, and the server answers when something changes.
 * The SSH connection of the page is not used, because that one ends with the page.
 */
class NoticeService : Service() {
    @Volatile private var stopped = false
    @Volatile private var open: HttpURLConnection? = null
    @Volatile private var askedAt = 0L
    @Volatile private var kicked = false
    private val wake = Object()
    private val prefs by lazy { prefsOf(this) }
    private val manager by lazy { getSystemService(NotificationManager::class.java) }
    private val awake by lazy { getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "stealfire:notices").apply { setReferenceCounted(false) } }
    private val network = object : ConnectivityManager.NetworkCallback() {
        private var last: Network? = null
        override fun onAvailable(network: Network) { val changed = last != null && last != network; last = network; if (changed || open == null) kick() }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        channels(this)
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        try {
            ServiceCompat.startForeground(this, HERE, waiting(), type)
        } catch (e: IllegalStateException) { // Android 12 and later: not allowed to start from the background at this moment
            note(prefs, "系统不允许在后台启动：${e.message}")
            stopped = true
            stopSelf()
            return
        }
        running = this
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
        Thread({ run() }, "notices").start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = if (stopped) START_NOT_STICKY else START_STICKY

    override fun onDestroy() {
        stopped = true
        if (running === this) {
            running = null
            getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        }
        kick()
        if (awake.isHeld) awake.release()
        super.onDestroy()
    }

    /** Asks now instead of after the pause; an open question is put again. */
    fun kick() {
        kicked = true
        val old = open
        Thread { runCatching { old?.disconnect() } }.start() // closing a connection is network work, which the main thread may not do
        synchronized(wake) { wake.notifyAll() }
    }

    /** The clock of a sleeping phone stands still for a waiting thread, so a dead connection is found from here. */
    @SuppressLint("WakelockTimeout")
    fun watch() {
        awake.acquire(20_000)
        if (SystemClock.elapsedRealtime() - askedAt > (WAIT + 20) * 1000L) kick()
    }

    private fun run() {
        var tag = ""
        var failures = 0
        while (!stopped) {
            kicked = false
            val pause = try {
                awake.acquire(20_000)
                val answer = ask(tag)
                awake.acquire(20_000)
                failures = 0
                if (answer == null) {
                    tag = ""
                    note(prefs, "还没有登录：打开 Steal Fire 登录一次")
                    show(emptyList())
                    15 * 60_000L
                } else {
                    tag = answer.tag
                    note(prefs, null)
                    show(answer.items)
                    0L
                }
            } catch (e: Exception) {
                if (stopped) break
                tag = ""
                if (kicked) 0L else {
                    note(prefs, e.message ?: e.javaClass.simpleName)
                    pauseAfter(++failures)
                }
            }
            if (pause > 0) synchronized(wake) { if (!kicked && !stopped) wake.wait(pause) }
        }
    }

    /** Null means that nobody is logged in. */
    private fun ask(tag: String): Answer? {
        val base = prefs.getString("url", DEFAULT_URL)!!.trimEnd('/')
        val pages = if (prefs.getString("mode", "ssh") == "address") listOf(base, TUNNEL_URL) else listOf(TUNNEL_URL, base)
        for (login in pages.mapNotNull { loginOf(CookieManager.getInstance().getCookie(it)) }.distinct()) {
            val c = URL("$base/api/notices?after=$tag&wait=$WAIT").openConnection() as HttpURLConnection
            try {
                open = c
                askedAt = SystemClock.elapsedRealtime()
                if (kicked || stopped) throw IOException("again")
                c.connectTimeout = 20_000
                c.readTimeout = (WAIT + 15) * 1000
                c.instanceFollowRedirects = false
                c.useCaches = false
                c.setRequestProperty("Cookie", login)
                when (val code = c.responseCode) {
                    200 -> return parseAnswer(c.inputStream.bufferedReader().use { it.readText() })
                    401 -> continue
                    404 -> throw IOException("服务器上还没有这个功能")
                    else -> throw IOException("服务器回答 HTTP $code")
                }
            } finally {
                open = null
                c.disconnect()
            }
        }
        return null
    }

    private fun show(items: List<Notice>) {
        if (stopped) return
        val step = nextStep(prefs.getStringSet("told", null), items, onScreen)
        val ids = items.map { it.id }.toSet()
        for (old in manager.activeNotifications) if (old.tag != null && old.tag !in ids) manager.cancel(old.tag, old.id) // read on another device
        for (x in step.show.asReversed()) manager.notify(x.id, 2, about(x))
        if (step.show.isNotEmpty()) Log.i(TAG, "told ${step.show.size}")
        prefs.edit().putStringSet("told", step.known).apply()
    }

    private fun about(x: Notice): Notification = NotificationCompat.Builder(this, DONE)
        .setSmallIcon(R.drawable.ic_notice).setColor(0xFFD97757.toInt())
        .setContentTitle(x.title).setContentText(x.text)
        .setWhen(if (x.at > 0) x.at else System.currentTimeMillis()).setShowWhen(true)
        .setCategory(NotificationCompat.CATEGORY_STATUS).setPriority(NotificationCompat.PRIORITY_HIGH)
        .setAutoCancel(true).setContentIntent(opens(x.id)).build()

    private fun waiting(): Notification = NotificationCompat.Builder(this, WAITING)
        .setSmallIcon(R.drawable.ic_notice).setContentTitle("正在等待任务完成")
        .setGroup(WAITING) // otherwise Android folds it together with a finished task, and the first tap only unfolds them
        .setPriority(NotificationCompat.PRIORITY_LOW).setOngoing(true).setShowWhen(false).setContentIntent(opens(null)).build()

    private fun opens(id: String?): PendingIntent = PendingIntent.getActivity(this, id?.hashCode() ?: 0,
        Intent(this, MainActivity::class.java).setAction(if (id == null) Intent.ACTION_MAIN else "$ACTION_OPEN.$id").putExtra(EXTRA_ID, id).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    companion object {
        const val DONE = "done"
        const val WAITING = "waiting"
        const val EXTRA_ID = "conversation"
        private const val ACTION_OPEN = "cn.stealfire.android.OPEN"
        @Volatile private var running: NoticeService? = null
        /** True while the page is on the screen: it shows by itself what has happened. */
        @Volatile var onScreen = false

        fun prefsOf(context: Context): SharedPreferences = context.getSharedPreferences("stealfire", Context.MODE_PRIVATE)
        fun wanted(context: Context) = prefsOf(context).getBoolean("notify", false)

        private fun note(prefs: SharedPreferences, error: String?) {
            if (error != null) Log.w(TAG, error)
            prefs.edit().apply { if (error == null) { putLong("noticesAt", System.currentTimeMillis()); remove("noticesError") } else putString("noticesError", error) }.apply()
        }

        fun channels(context: Context) = context.getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(
            NotificationChannel(DONE, "任务完成", NotificationManager.IMPORTANCE_HIGH).apply { description = "回复结束了，或者 Claude 在等你回答" },
            NotificationChannel(WAITING, "后台等待", NotificationManager.IMPORTANCE_LOW).apply { description = "系统要求：应用在后台等待时必须显示这一条"; setShowBadge(false) }))

        fun canShow(context: Context) = context.getSystemService(NotificationManager::class.java).areNotificationsEnabled() &&
            (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
        fun mayRunAlways(context: Context) = context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)

        private fun alarm(context: Context) = PendingIntent.getBroadcast(context, 0, Intent(context, NoticeReceiver::class.java).setAction(ACTION_WATCH), PendingIntent.FLAG_IMMUTABLE)

        /** Starts, checks or ends the waiting, whatever the setting says. */
        fun follow(context: Context) {
            val alarms = context.getSystemService(AlarmManager::class.java)
            if (!wanted(context)) {
                alarms.cancel(alarm(context))
                context.stopService(Intent(context, NoticeService::class.java))
                return
            }
            alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + WATCH_EVERY, alarm(context))
            val now = running
            if (now != null) return now.watch()
            try {
                ContextCompat.startForegroundService(context, Intent(context, NoticeService::class.java))
            } catch (e: IllegalStateException) { // see onCreate
                note(prefsOf(context), "系统不允许在后台启动：${e.message}")
            }
        }

        /** After a login or a change of the address. */
        fun askAgain() { running?.kick() }

        /** For the settings: whether it works, and if not, what is missing. */
        fun status(context: Context): String {
            if (!wanted(context)) return "已关闭"
            val prefs = prefsOf(context)
            val at = prefs.getLong("noticesAt", 0)
            return listOfNotNull(
                if (canShow(context)) null else "系统没有允许 Steal Fire 发通知",
                if (mayRunAlways(context)) null else "电池优化没有关，锁屏后可能收不到",
                prefs.getString("noticesError", null)?.let { "上一次询问服务器没有成功：$it" },
                if (at == 0L) "还没有连上过服务器" else "上一次连上服务器：" + android.text.format.DateUtils.getRelativeTimeSpanString(at),
            ).joinToString("\n")
        }
    }
}

/** After a restart of the phone, after an update of the app, and every ten minutes. */
class NoticeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action in setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, ACTION_WATCH)) NoticeService.follow(context)
    }
}

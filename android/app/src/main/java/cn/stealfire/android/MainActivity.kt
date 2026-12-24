package cn.stealfire.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

const val TUNNEL_URL = "http://127.0.0.1:$LOCAL_PORT/"
const val DEFAULT_URL = "https://stealfire.fdmxllex.cn/"
private const val BG = 0xFF1B1A19.toInt()
private const val FG = 0xFFECE9E4.toInt()
private const val MUTED = 0xFFA8A29A.toInt()
private const val ACCENT = 0xFFD97757.toInt()

// Tells the app the colour of the page's skin, now and after every change.
private const val WATCH_COLOR = """(() => {
  if (window.stealFireColor) return; window.stealFireColor = true;
  const tell = () => { const m = document.querySelector('meta[name="theme-color"]'); if (m) StealFireShell.color(m.content); };
  new MutationObserver(tell).observe(document.head, { subtree: true, childList: true, attributes: true, attributeFilter: ["content"] }); tell();
})()"""

/** One window: the Steal Fire page in a WebView, opened through the phone's own SSH connection to the server (or through the web address). */
class MainActivity : Activity() {
    private val prefs by lazy { getSharedPreferences("stealfire", Context.MODE_PRIVATE) }
    private val key by lazy { PhoneKey(filesDir) }
    private val main = Handler(Looper.getMainLooper())
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var overlay: ScrollView
    private lateinit var panel: LinearLayout
    private var tunnel: Tunnel? = null
    private var pageShown = false
    private var everReady = false
    private var pageFailed = false // the page could not be loaded, so it has to be loaded again although the address is the same
    private var startedAt = 0L
    private var lastFailure: String? = null
    private var lastState: TunnelState? = null
    private var chooser: ValueCallback<Array<Uri>>? = null
    private var target: String? = null // the conversation of a notice that was tapped, until the page has opened it

    private val mode get() = prefs.getString("mode", "ssh")!!
    private fun server(): Server? {
        val host = prefs.getString("host", "")!!.trim()
        val user = prefs.getString("user", "")!!.trim()
        if (host.isEmpty() || user.isEmpty()) return null
        return Server(host, prefs.getInt("port", 22), user)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        key.ensure("stealfire-android-${Build.MODEL.replace(Regex("[^A-Za-z0-9._-]"), "")}")
        buildViews()
        takeTarget(intent)
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { back() }
        connect()
        if (wantsSettings(intent)) openSettings()
        if (System.currentTimeMillis() - prefs.getLong("checkedAt", 0) > 12 * 3600_000L) {
            prefs.edit().putLong("checkedAt", System.currentTimeMillis()).apply()
            Updater(this).check(quiet = true)
        }
    }

    // A long press on the app icon offers "设置", because the page itself covers the whole window.
    private fun wantsSettings(intent: Intent?) = intent?.action == "cn.stealfire.android.SETTINGS"
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); if (wantsSettings(intent)) openSettings(); takeTarget(intent); openTarget() }

    // ---------- notices ----------
    private fun takeTarget(intent: Intent?) { intent?.getStringExtra(NoticeService.EXTRA_ID)?.takeIf { CONVERSATION.matches(it) }?.let { target = it } }

    /** Only the page itself can open a conversation, so this waits until the page is there and somebody is logged in. */
    private fun openTarget() {
        val id = target ?: return
        if (!pageShown || pageFailed || web.progress < 100 || Uri.parse(web.url ?: return).path != "/") return
        target = null
        web.evaluateJavascript("location.hash = '#/s/$id'", null)
    }

    private fun pageReady(url: String) {
        if (Uri.parse(url).path != "/") return // the login
        openTarget()
        if (NoticeService.wanted(this)) {
            NoticeService.askAgain()
            if (!prefs.getBoolean("batteryAsked", false) && NoticeService.canShow(this)) askForBattery() // the app was closed between the two questions
        }
        else if (!prefs.contains("notify") && !asking) { asking = true; offerNotices() }
    }

    private var asking = false
    private fun offerNotices() {
        AlertDialog.Builder(this).setTitle("任务完成时通知你？")
            .setMessage("Claude 回复完了，或者在等你回答时，手机会收到通知，点开就是那个对话。\n\n为此 Steal Fire 要在后台一直连着服务器：通知栏里会有一条“正在等待任务完成”，也会多用一点电。\n\n接下来系统会问两件事，都要允许：发送通知；不受电池优化限制。")
            .setPositiveButton("开启") { _, _ -> setNotices(true) }
            .setNegativeButton("不用") { _, _ -> setNotices(false) }
            .show()
    }

    private fun setNotices(on: Boolean) {
        prefs.edit().putBoolean("notify", on).remove("told").apply() // what ended before this moment is not news
        if (!on) { NoticeService.follow(this); return }
        NoticeService.channels(this)
        if (Build.VERSION.SDK_INT >= 33 && !NoticeService.canShow(this)) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY)
        else askForBattery()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != NOTIFY || grantResults.isEmpty()) return
        if (!NoticeService.canShow(this)) toast("系统没有允许发通知。可以在系统设置里找到 Steal Fire，再打开通知")
        askForBattery()
    }

    @SuppressLint("BatteryLife") // the app is not in a store, and without this Android cuts the connection of a phone that lies still
    private fun askForBattery() {
        NoticeService.follow(this)
        prefs.edit().putBoolean("batteryAsked", true).apply()
        if (!NoticeService.mayRunAlways(this)) open(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
    }

    private fun open(intent: Intent) { runCatching { startActivity(intent) }.onFailure { toast("系统没有这个页面，请在系统设置里找到 Steal Fire") } }

    private fun showNotices() {
        val on = NoticeService.wanted(this)
        AlertDialog.Builder(this).setTitle("任务完成通知")
            .setMessage(NoticeService.status(this) + "\n\n如果锁屏一段时间后收不到：在系统的应用设置里，把 Steal Fire 的“自启动”和“后台运行”（有的手机写作“允许完全后台行为”）都打开。")
            .setPositiveButton(if (on) "关闭通知" else "开启通知") { _, _ -> setNotices(!on) }
            .setNeutralButton("系统应用设置") { _, _ -> open(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }
            .setNegativeButton("返回", null).show()
    }

    // ---------- connection ----------
    private fun connect() {
        tunnel?.stop(); tunnel = null
        pageShown = false; everReady = false; lastFailure = null; lastState = null; startedAt = System.currentTimeMillis()
        if (mode == "address") { show(prefs.getString("url", DEFAULT_URL)!!); return }
        val server = server() ?: return showSetup()
        showOverlay("正在连接服务器", "${server.user}@${server.host}:${server.port}", key = false, actions = listOf("设置" to ::openSettings))
        lateinit var mine: Tunnel
        mine = Tunnel(server, key, { prefs.getString("hostKey:${server.host}:${server.port}", null) },
            { prefs.edit().putString("hostKey:${server.host}:${server.port}", it).apply() },
            { state -> main.post { if (tunnel === mine) onTunnel(state) } })
        tunnel = mine; mine.start()
        main.postDelayed({ if (tunnel === mine && !everReady && lastState !is TunnelState.KeyRefused && lastState !is TunnelState.HostChanged) explainFailure() }, 20_000)
    }

    private fun onTunnel(state: TunnelState) {
        if (state != TunnelState.Connecting) lastState = state
        when (state) {
            TunnelState.Ready -> { everReady = true; if (!pageShown) show(TUNNEL_URL) }
            TunnelState.Connecting -> Unit // the page says itself when the server stays silent
            TunnelState.KeyRefused -> if (!pageShown) showOverlay("服务器还不认识这台手机",
                "把下面这行公钥发给管理员，加到服务器上以后，这里会自动连上。这把钥匙只能打开 Steal Fire，不能登录服务器。",
                key = true, actions = listOf("复制公钥" to ::copyKey, "设置" to ::openSettings))
            is TunnelState.HostChanged -> showOverlay("服务器的身份变了",
                "第一次连接时服务器的指纹是\n${state.known}\n这次是\n${state.seen}\n\n如果服务器没有重装过，可能有人在中间冒充它。确认无误后再信任。",
                key = false, actions = listOf("信任新的指纹" to { forgetHost(); connect() }, "设置" to ::openSettings))
            is TunnelState.Failed -> { lastFailure = state.reason; if (!pageShown && System.currentTimeMillis() - startedAt > 8000) explainFailure() }
        }
    }

    private fun explainFailure() {
        if (pageShown || everReady) return
        showOverlay("连不上服务器", "${lastFailure ?: "20 秒内没有连上"}\n\n会继续自动重试。也可以先用网址打开，网址要经过 Cloudflare，会慢一些。",
            key = false, actions = listOf("重试" to ::connect, "用网址打开" to { show(prefs.getString("url", DEFAULT_URL)!!) }, "设置" to ::openSettings))
    }

    private fun show(url: String) {
        pageShown = true
        overlay.visibility = View.GONE; paintFrame()
        if (pageFailed || web.url?.startsWith(url) != true) web.loadUrl(url)
        pageFailed = false
        openTarget()
    }

    private fun forgetHost() { server()?.let { prefs.edit().remove("hostKey:${it.host}:${it.port}").apply() } }

    // ---------- views ----------
    @SuppressLint("SetJavaScriptEnabled")
    private fun buildViews() {
        root = FrameLayout(this)
        web = WebView(this).apply {
            setBackgroundColor(pageColor)
            settings.javaScriptEnabled = true
            addJavascriptInterface(object {
                @JavascriptInterface fun color(value: String) { // called on a thread of the WebView
                    if (!Regex("#[0-9a-fA-F]{6}").matches(value)) return
                    main.post { prefs.edit().putInt("pageColor", Color.parseColor(value)).apply(); web.setBackgroundColor(pageColor); paintFrame() }
                }
            }, "StealFireShell")
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.userAgentString = "${settings.userAgentString} StealFireAndroid/${BuildConfig.VERSION_NAME}"
            webViewClient = object : WebViewClient() {
                override fun onPageCommitVisible(view: WebView, url: String) { view.evaluateJavascript(WATCH_COLOR, null) }
                override fun onPageFinished(view: WebView, url: String) { view.evaluateJavascript(WATCH_COLOR, null); if (pageShown && !pageFailed) pageReady(url) }
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val url = request.url
                    if (url.host == "127.0.0.1" || url.host == Uri.parse(prefs.getString("url", DEFAULT_URL)).host) return false
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) } // other sites open in the browser
                    return true
                }
                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (!request.isForMainFrame) return
                    pageFailed = true
                    if (request.url.host == "127.0.0.1") { // the connection comes back by itself; then the page is loaded again
                        pageShown = false; everReady = false; lastFailure = "页面没有加载成功：${error.description}"
                        explainFailure()
                        if (tunnel?.connected == true) main.postDelayed({ if (pageFailed && !pageShown && tunnel?.connected == true) show(TUNNEL_URL) }, 3000)
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                    chooser?.onReceiveValue(null); chooser = callback
                    return runCatching { startActivityForResult(params.createIntent(), PICK) }.isSuccess.also { if (!it) { chooser = null; callback.onReceiveValue(null) } }
                }
            }
            setDownloadListener { url, userAgent, disposition, mime, _ -> download(url, userAgent, disposition, mime) }
        }
        CookieManager.getInstance().setAcceptCookie(true)
        panel = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(24), dp(48), dp(24), dp(24)) }
        overlay = ScrollView(this).apply { setBackgroundColor(BG); addView(panel) }
        root.addView(web, FrameLayout.LayoutParams(-1, -1))
        root.addView(overlay, FrameLayout.LayoutParams(-1, -1))
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)
        paintFrame()
    }

    // The strips behind the status bar and the navigation bar take the colour of what is shown between them.
    private val pageColor get() = prefs.getInt("pageColor", BG)
    private fun paintFrame() {
        val color = if (overlay.visibility == View.VISIBLE) BG else pageColor
        root.setBackgroundColor(color)
        @Suppress("DEPRECATION") run { window.statusBarColor = color; window.navigationBarColor = color } // Android 14 and older
        val light = Color.luminance(color) > 0.4f
        WindowInsetsControllerCompat(window, root).run { isAppearanceLightStatusBars = light; isAppearanceLightNavigationBars = light }
    }

    private fun showOverlay(title: String, detail: String, key: Boolean, actions: List<Pair<String, () -> Unit>>) {
        panel.removeAllViews()
        panel.addView(text("Steal Fire", 14f, ACCENT, bold = true))
        panel.addView(text(title, 22f, FG, bold = true).apply { setPadding(0, dp(12), 0, dp(8)) })
        panel.addView(text(detail, 15f, MUTED))
        if (key) panel.addView(text(this.key.publicKey, 13f, FG).apply {
            typeface = Typeface.MONOSPACE; setTextIsSelectable(true)
            setPadding(dp(12), dp(12), dp(12), dp(12)); setBackgroundColor(0xFF2A2826.toInt())
            layoutParams = LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(16) }
        })
        for ((label, act) in actions) panel.addView(Button(this).apply {
            text = label; isAllCaps = false; setOnClickListener { act() }
            layoutParams = LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(12) }
        })
        overlay.visibility = View.VISIBLE; paintFrame()
    }

    private fun showSetup() = showOverlay("先填写服务器",
        "在设置里填服务器的地址、SSH 端口和用户名（三项都要填）。再把下面这行公钥发给管理员，加到服务器上。这把钥匙只能打开 Steal Fire，不能登录服务器。",
        key = true, actions = listOf("设置" to ::openSettings, "复制公钥" to ::copyKey))

    private fun openSettings() {
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), 0) }
        fun field(label: String, value: String, number: Boolean = false) = EditText(this).apply {
            hint = label; setText(value); isSingleLine = true
            if (number) inputType = InputType.TYPE_CLASS_NUMBER
            box.addView(text(label, 12f, Color.GRAY)); box.addView(this)
        }
        val modes = RadioGroup(this).apply { orientation = RadioGroup.HORIZONTAL }
        val ssh = RadioButton(this).apply { text = "SSH 直连"; id = View.generateViewId() }
        val addr = RadioButton(this).apply { text = "网址"; id = View.generateViewId() }
        modes.addView(ssh); modes.addView(addr); modes.check(if (mode == "address") addr.id else ssh.id)
        box.addView(text("连接方式", 12f, Color.GRAY)); box.addView(modes)
        val host = field("服务器地址", prefs.getString("host", "")!!)
        val port = field("SSH 端口", prefs.getInt("port", 22).toString(), number = true)
        val user = field("用户名", prefs.getString("user", "")!!)
        val url = field("网址", prefs.getString("url", DEFAULT_URL)!!)
        box.addView(text("版本 ${BuildConfig.VERSION_NAME}", 12f, Color.GRAY).apply { setPadding(0, dp(12), 0, 0) })
        val dialog = AlertDialog.Builder(this).setTitle("设置").setView(ScrollView(this).apply { addView(box) })
            .setPositiveButton("保存") { _, _ ->
                val p = port.text.toString().toIntOrNull()?.takeIf { it in 1..65535 } ?: 22
                prefs.edit().putString("mode", if (modes.checkedRadioButtonId == addr.id) "address" else "ssh")
                    .putString("host", host.text.toString().trim()).putInt("port", p).putString("user", user.text.toString().trim())
                    .putString("url", url.text.toString().trim().ifEmpty { DEFAULT_URL }).apply()
                web.loadUrl("about:blank"); connect()
            }
            .setNegativeButton("取消", null)
            .setNeutralButton("更多", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
                AlertDialog.Builder(this).setItems(arrayOf("任务完成通知", "检查更新", "复制本机公钥", "忘记服务器指纹")) { _, which ->
                    when (which) { 0 -> showNotices(); 1 -> Updater(this).check(quiet = false); 2 -> copyKey(); 3 -> { forgetHost(); toast("下次连接时重新记住服务器指纹") } }
                }.show()
            }
        }
        dialog.show()
    }

    private fun copyKey() {
        (getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Steal Fire 公钥", key.publicKey))
        toast("公钥已复制")
    }

    private fun download(url: String, userAgent: String, disposition: String?, mime: String?) {
        if (!url.startsWith("http")) return toast("这个文件不能直接下载")
        val name = URLUtil.guessFileName(url, disposition, mime)
        val request = DownloadManager.Request(Uri.parse(url)).setMimeType(mime).addRequestHeader("User-Agent", userAgent)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("Cookie", it) }
        (getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
        toast("正在下载 $name")
    }

    @Deprecated("Activity result API of the platform")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == PICK) { chooser?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data)); chooser = null }
    }

    private fun back() { if (overlay.visibility != View.VISIBLE && web.canGoBack()) web.goBack() else moveTaskToBack(true) }
    @Deprecated("Back before Android 13")
    override fun onBackPressed() = back()

    override fun onStart() { super.onStart(); NoticeService.onScreen = true; if (NoticeService.wanted(this)) NoticeService.follow(this) }
    override fun onStop() { super.onStop(); NoticeService.onScreen = false }
    override fun onResume() { super.onResume(); web.onResume(); tunnel?.poke() }
    override fun onPause() { super.onPause(); web.onPause(); CookieManager.getInstance().flush() }
    override fun onDestroy() { tunnel?.stop(); web.destroy(); super.onDestroy() }

    private fun text(s: String, size: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
        text = s; textSize = size; setTextColor(color); if (bold) typeface = Typeface.DEFAULT_BOLD; gravity = Gravity.START
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()

    private companion object { const val PICK = 7; const val NOTIFY = 8 }
}

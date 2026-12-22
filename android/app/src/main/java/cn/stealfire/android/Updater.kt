package cn.stealfire.android

import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Environment
import android.provider.Settings
import android.widget.Toast
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

const val RELEASES = "https://api.github.com/repos/JingyangYi/steal-fire-desktop/releases/latest"

data class Release(val version: String, val apkUrl: String, val apkName: String)

/** Reads the newest release; the Android package is the asset whose name ends in -android.apk. */
fun newestRelease(): Release? {
    val c = URL(RELEASES).openConnection() as HttpURLConnection
    c.connectTimeout = 15_000; c.readTimeout = 20_000
    c.setRequestProperty("Accept", "application/vnd.github+json")
    c.setRequestProperty("User-Agent", "StealFire-Android")
    try {
        if (c.responseCode != 200) throw IllegalStateException("GitHub 返回 ${c.responseCode}")
        val json = JSONObject(c.inputStream.bufferedReader().readText())
        val assets = json.getJSONArray("assets")
        for (i in 0 until assets.length()) {
            val a = assets.getJSONObject(i)
            val name = a.getString("name")
            if (name.endsWith("-android.apk")) return Release(json.getString("tag_name").removePrefix("v"), a.getString("browser_download_url"), name)
        }
        return null
    } finally { c.disconnect() }
}

/** True when [a] is a newer version than [b]; versions are major.minor.patch, a suffix such as -dev counts as older. */
fun newer(a: String, b: String): Boolean {
    fun parts(v: String) = v.substringBefore("-").split(".").map { it.toIntOrNull() ?: 0 } + listOf(if (v.contains("-")) 0 else 1)
    val x = parts(a); val y = parts(b)
    for (i in 0 until maxOf(x.size, y.size)) { val d = x.getOrElse(i) { 0 } - y.getOrElse(i) { 0 }; if (d != 0) return d > 0 }
    return false
}

/** Downloads the package with the system's download manager and hands it to the installer; Android asks the user to confirm. */
class Updater(private val activity: Activity) {
    fun check(quiet: Boolean) {
        Thread {
            val result = runCatching { newestRelease() }
            activity.runOnUiThread {
                val release = result.getOrNull()
                when {
                    result.isFailure -> if (!quiet) toast("检查更新失败：${result.exceptionOrNull()?.message}")
                    release == null || !newer(release.version, BuildConfig.VERSION_NAME) -> if (!quiet) toast("已是最新版本 ${BuildConfig.VERSION_NAME}")
                    else -> AlertDialog.Builder(activity)
                        .setTitle("Steal Fire 有新版本 ${release.version}")
                        .setMessage("当前版本 ${BuildConfig.VERSION_NAME}。下载后由系统安装，登录和设置会保留。")
                        .setPositiveButton("下载安装") { _, _ -> download(release) }
                        .setNegativeButton("以后再说", null)
                        .show()
                }
            }
        }.start()
    }

    private fun download(release: Release) {
        val dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: return toast("手机存储不可用")
        val file = File(dir, release.apkName).also { it.delete() }
        val manager = activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
        val id = manager.enqueue(DownloadManager.Request(Uri.parse(release.apkUrl))
            .setTitle("Steal Fire ${release.version}")
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationUri(Uri.fromFile(file)))
        toast("正在下载 ${release.version}，完成后会打开安装界面")
        ContextCompat.registerReceiver(activity, object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1) != id) return
                activity.unregisterReceiver(this)
                val ok = manager.query(DownloadManager.Query().setFilterById(id)).use { c -> c.moveToFirst() && c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS)) == DownloadManager.STATUS_SUCCESSFUL }
                if (ok && file.length() > 0) install(file) else toast("下载失败，可以在设置里再试一次")
            }
        }, IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE), ContextCompat.RECEIVER_EXPORTED)
    }

    private fun install(file: File) {
        if (!activity.packageManager.canRequestPackageInstalls()) {
            toast("请允许 Steal Fire 安装应用，然后回来再点一次“检查更新”")
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
            return
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.files", file)
        activity.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    private fun toast(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()
}

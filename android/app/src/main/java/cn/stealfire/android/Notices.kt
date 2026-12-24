package cn.stealfire.android

import org.json.JSONObject

/** One conversation that waits for the reader. [kind]: done, question, stopped (the reply has ended) or ask (Claude is waiting for an answer or a permission). */
data class Notice(val id: String, val title: String, val kind: String, val at: Long) {
    /** The same reply keeps this name, a later reply in the same conversation gets another one. */
    val name get() = if (kind == "ask") "$id ask" else "$id $kind $at"
    val text get() = when (kind) {
        "done" -> "任务完成了"
        "question" -> "回复完了，在等你回答"
        "stopped" -> "停下了，没有正常完成"
        "ask" -> "正在等你回答或批准"
        else -> "有新的状态"
    }
}

class Answer(val tag: String, val items: List<Notice>)

val CONVERSATION = Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")

/** Throws when the answer is not what the server promises, for example a page of the network's login. */
fun parseAnswer(json: String): Answer {
    val o = JSONObject(json)
    val list = o.getJSONArray("items")
    val items = (0 until list.length()).map { list.getJSONObject(it) }
        .map { Notice(it.getString("id"), it.getString("title"), it.getString("kind"), it.getLong("at")) }
    require(items.all { CONVERSATION.matches(it.id) }) { "服务器的回答不完整" }
    return Answer(o.getString("tag"), items)
}

/** [show] is new for the phone, [known] is what to remember. The very first answer ([before] is null) is only remembered: these replies are older than the wish to be told. */
class Step(val show: List<Notice>, val known: Set<String>)

fun nextStep(before: Set<String>?, items: List<Notice>, onScreen: Boolean) =
    Step(if (before == null || onScreen) emptyList() else items.filter { it.name !in before }, items.map { it.name }.toSet())

/** The login of the page: only this one cookie leaves the WebView. */
fun loginOf(cookies: String?): String? = cookies?.split(";")?.map { it.trim() }?.firstOrNull { it.startsWith("sf_session=") && it.length > 11 }

fun pauseAfter(failures: Int) = (1000L shl failures.coerceIn(1, 9)).coerceAtMost(300_000L)

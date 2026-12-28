package com.example.videocall.update

import android.content.Context
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * Begent Store 업데이트 확인 (규격: https://store.begentgroup.com/docs/update-api)
 *
 * 앱 시작 시 12시간에 한 번 스토어의 최신 Android 버전을 확인하고, 더 높은 버전이 있으면 대화상자를 띄운다.
 * "업데이트"는 스토어 앱 페이지를 시스템 브라우저로 연다. "나중에"를 누른 버전은 다시 묻지 않는다.
 * 네트워크 오류 등 실패는 조용히 무시한다.
 *
 * 스토어에 올릴 때의 버전(store.mjs deploy --version)은 build.gradle.kts 의 versionName 과 같게 쓴다.
 */
object StoreUpdate {
    private const val STORE = "https://store.begentgroup.com"
    private const val SLUG = "app-86d374"
    private const val INTERVAL_MS = 12 * 3600_000L

    data class Update(val version: String, val notes: String, val pageUrl: String)

    private fun prefs(context: Context) = context.getSharedPreferences("store_update", Context.MODE_PRIVATE)

    /** 새 버전이 있으면 돌려준다. 확인할 때가 아니거나, 최신이거나, 실패하면 null */
    suspend fun check(context: Context): Update? = withContext(Dispatchers.IO) {
        try {
            val prefs = prefs(context)
            val now = System.currentTimeMillis()
            if (now - prefs.getLong("checked_at", 0) < INTERVAL_MS) return@withContext null
            val current = context.packageManager.getPackageInfo(context.packageName, 0).versionName
                ?: return@withContext null
            val url = URL("$STORE/api/v1/apps/$SLUG/version?platform=android&current=" + URLEncoder.encode(current, "UTF-8"))
            val conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 5000
                readTimeout = 5000
            }
            try {
                if (conn.responseCode != 200) return@withContext null
                val json = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                prefs.edit().putLong("checked_at", now).apply()
                if (!json.optBoolean("update_available")) return@withContext null
                val latest = json.getJSONObject("latest")
                val version = latest.getString("version")
                if (prefs.getString("skipped", null) == version) return@withContext null
                Update(version, latest.optString("notes"), latest.optString("page_url").ifBlank { json.getString("page_url") })
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    fun skip(context: Context, version: String) {
        prefs(context).edit().putString("skipped", version).apply()
    }
}

/** 앱 최상단에 한 번 놓는다. 새 버전이 있을 때만 대화상자를 띄운다. */
@Composable
fun StoreUpdateDialog() {
    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    var update by remember { mutableStateOf<StoreUpdate.Update?>(null) }
    LaunchedEffect(Unit) { update = StoreUpdate.check(context.applicationContext) }

    val u = update ?: return
    AlertDialog(
        onDismissRequest = { update = null },
        title = { Text("새 버전 ${u.version}") },
        text = { Text(u.notes.ifBlank { "새 버전이 나왔습니다. 스토어에서 받으세요." }) },
        confirmButton = {
            TextButton(onClick = {
                update = null
                runCatching { uriHandler.openUri(u.pageUrl) }
            }) { Text("업데이트") }
        },
        dismissButton = {
            TextButton(onClick = {
                StoreUpdate.skip(context.applicationContext, u.version)
                update = null
            }) { Text("나중에") }
        },
    )
}

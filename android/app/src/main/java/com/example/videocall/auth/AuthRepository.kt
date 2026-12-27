package com.example.videocall.auth

import com.example.videocall.Prefs
import com.example.videocall.signaling.ConnectionState
import com.example.videocall.signaling.SignalingClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

data class Session(val token: String, val userId: String, val name: String)

class AuthException(message: String) : Exception(message)

/** 회원가입/로그인/로그아웃 (REST API) 과 로그인 세션 보관 */
class AuthRepository(
    private val baseUrl: String,
    private val prefs: Prefs,
    private val signaling: SignalingClient,
) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val _session = MutableStateFlow(prefs.session)
    val session: StateFlow<Session?> = _session.asStateFlow()

    init {
        // 저장된 토큰이 있으면 자동 로그인
        _session.value?.let { signaling.connect(it.token) }
        // 토큰이 무효가 되면 로그인 화면으로
        scope.launch {
            signaling.state.collect { if (it is ConnectionState.AuthFailed) clearSession() }
        }
        // 내 이름이 바뀌면 (다른 기기에서 바꾼 경우 포함) 저장된 세션도 갱신
        scope.launch {
            signaling.messages.collect { msg ->
                val user = msg.optJSONObject("user")
                if (msg.optString("type") == "profile" && user != null) setName(user.optString("id"), user.optString("name"))
            }
        }
    }

    suspend fun login(userId: String, password: String) =
        authenticate("/api/login", JSONObject().put("userId", userId).put("password", password))

    suspend fun signup(userId: String, password: String, name: String) =
        authenticate("/api/signup", JSONObject().put("userId", userId).put("password", password).put("name", name))

    fun logout() {
        val token = _session.value?.token
        signaling.disconnect()
        clearSession()
        if (token != null) {
            scope.launch {
                runCatching {
                    http.newCall(
                        Request.Builder().url("$baseUrl/api/logout")
                            .header("Authorization", "Bearer $token")
                            .post(ByteArray(0).toRequestBody())
                            .build()
                    ).execute().close()
                }
            }
        }
    }

    /** 표시 이름 변경 */
    suspend fun updateName(name: String) {
        val user = authed("/api/me", JSONObject().put("name", name.trim())).getJSONObject("user")
        setName(user.getString("id"), user.getString("name"))
    }

    /** 사용자 검색에 내 계정이 나오는지 (서버에서 현재 값을 받아 온다) */
    suspend fun isSearchable(): Boolean =
        authed("/api/me", JSONObject()).getJSONObject("user").optBoolean("searchable", true)

    /** 사용자 검색에 내 계정을 보일지 설정. 바뀐 값을 돌려준다 */
    suspend fun setSearchable(searchable: Boolean): Boolean =
        authed("/api/me", JSONObject().put("searchable", searchable)).getJSONObject("user").optBoolean("searchable", searchable)

    /** 비밀번호 변경. 이 기기의 로그인은 유지되고 다른 기기는 로그아웃된다. */
    suspend fun changePassword(currentPassword: String, newPassword: String) {
        authed("/api/me/password", JSONObject().put("currentPassword", currentPassword).put("newPassword", newPassword))
    }

    @Synchronized
    private fun setName(userId: String, name: String) {
        val current = _session.value ?: return
        if (current.userId != userId || current.name == name || name.isEmpty()) return
        val updated = current.copy(name = name)
        prefs.session = updated
        _session.value = updated
    }

    /** 로그인한 상태에서 부르는 API. 실패하면 AuthException. */
    private suspend fun authed(path: String, body: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        val token = _session.value?.token ?: throw AuthException("로그인이 필요합니다")
        val request = Request.Builder()
            .url(baseUrl + path)
            .header("Authorization", "Bearer $token")
            .post(body.toString().toRequestBody(JSON))
            .build()
        try {
            http.newCall(request).execute().use { res ->
                val json = runCatching { JSONObject(res.body?.string().orEmpty()) }.getOrDefault(JSONObject())
                if (!res.isSuccessful) throw AuthException(json.optString("message").ifEmpty { "요청 실패 (${res.code})" })
                json
            }
        } catch (e: IOException) {
            throw AuthException("서버에 연결할 수 없습니다. 네트워크를 확인하세요")
        }
    }

    private suspend fun authenticate(path: String, body: JSONObject) {
        val session = withContext(Dispatchers.IO) {
            val request = Request.Builder()
                .url(baseUrl + path)
                .post(body.toString().toRequestBody(JSON))
                .build()
            try {
                http.newCall(request).execute().use { res ->
                    val json = runCatching { JSONObject(res.body?.string().orEmpty()) }.getOrDefault(JSONObject())
                    if (!res.isSuccessful) {
                        throw AuthException(json.optString("message").ifEmpty { "요청 실패 (${res.code})" })
                    }
                    val user = json.getJSONObject("user")
                    Session(json.getString("token"), user.getString("id"), user.getString("name"))
                }
            } catch (e: IOException) {
                throw AuthException("서버에 연결할 수 없습니다. 네트워크를 확인하세요")
            }
        }
        prefs.session = session
        _session.value = session
        signaling.connect(session.token)
    }

    private fun clearSession() {
        prefs.session = null
        _session.value = null
    }

    companion object {
        private val JSON = "application/json; charset=utf-8".toMediaType()
    }
}

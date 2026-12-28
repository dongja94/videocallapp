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

/** 서버의 Begent 계정(SSO) 설정 (GET /api/auth/config) */
data class SsoConfig(val issuer: String, val clientId: String, val accountUrl: String, val appRedirect: String)

/** Begent 계정 로그인 진행 상태 */
sealed interface SsoStep {
    data object Idle : SsoStep
    /** 로그인 화면(Custom Tab)에서 돌아와 서버와 확인하는 중 */
    data object Busy : SsoStep
    /** 처음 들어온 Begent 계정: 기존 영상통화 계정 연결 또는 새로 시작 */
    data class NeedLink(val linkToken: String, val name: String, val username: String) : SsoStep
    data class Failed(val message: String) : SsoStep
}

/**
 * 로그인(Begent 계정, SSO)/로그아웃과 로그인 세션 보관
 *
 * 로그인 흐름: Custom Tab 으로 SSO /authorize (PKCE) → videocall://oauth/callback?code&state 로 앱이 열림
 *  → 서버 POST /api/auth/sso/exchange (서버가 client_secret 으로 교환) → 앱 토큰 또는 계정 연결 화면
 */
class AuthRepository(
    private val baseUrl: String,
    private val prefs: Prefs,
    private val signaling: SignalingClient,
    private val context: android.content.Context,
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

    // ---- Begent 계정(SSO) ----
    private val ssoPrefs = context.getSharedPreferences("sso", android.content.Context.MODE_PRIVATE)
    private val _ssoStep = MutableStateFlow<SsoStep>(SsoStep.Idle)
    val ssoStep: StateFlow<SsoStep> = _ssoStep.asStateFlow()
    @Volatile private var ssoConfig: SsoConfig? = null

    /** 서버의 SSO 설정 (한 번 받아 두고 재사용) */
    suspend fun ssoConfig(): SsoConfig {
        ssoConfig?.let { return it }
        val json = request(Request.Builder().url("$baseUrl/api/auth/config").get().build())
        val sso = json.optJSONObject("sso")
        if (sso == null || !sso.optBoolean("enabled")) throw AuthException("서버에 Begent 계정 로그인이 설정되지 않았습니다")
        return SsoConfig(
            issuer = sso.getString("issuer"),
            clientId = sso.getString("clientId"),
            accountUrl = sso.getString("accountUrl"),
            appRedirect = sso.getString("appRedirect"),
        ).also { ssoConfig = it }
    }

    /** Begent 계정 로그인 화면을 Custom Tab 으로 연다 (activity: 현재 화면) */
    suspend fun startSso(activity: android.content.Context) {
        _ssoStep.value = SsoStep.Idle
        val cfg = ssoConfig()
        val verifier = randomUrlSafe(32)
        val state = randomUrlSafe(16)
        val challenge = android.util.Base64.encodeToString(
            java.security.MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()),
            B64_FLAGS,
        )
        ssoPrefs.edit().putString("verifier", verifier).putString("state", state).putString("redirect", cfg.appRedirect).apply()
        val uri = android.net.Uri.parse("${cfg.issuer}/authorize").buildUpon()
            .appendQueryParameter("client_id", cfg.clientId)
            .appendQueryParameter("redirect_uri", cfg.appRedirect)
            .appendQueryParameter("response_type", "code")
            .appendQueryParameter("scope", "openid profile email")
            .appendQueryParameter("state", state)
            .appendQueryParameter("code_challenge", challenge)
            .appendQueryParameter("code_challenge_method", "S256")
            .build()
        openInCustomTab(activity, uri)
    }

    /** videocall://oauth/callback 으로 앱이 열렸을 때 (MainActivity) */
    fun onSsoCallback(uri: android.net.Uri) {
        val state = ssoPrefs.getString("state", null)
        val verifier = ssoPrefs.getString("verifier", null)
        val redirect = ssoPrefs.getString("redirect", null)
        val error = uri.getQueryParameter("error")
        val code = uri.getQueryParameter("code")
        when {
            error != null -> {
                _ssoStep.value = SsoStep.Failed(if (error == "access_denied") "로그인을 취소했습니다" else "로그인 오류: $error")
                return
            }
            state == null || verifier == null || redirect == null || uri.getQueryParameter("state") != state || code == null -> {
                _ssoStep.value = SsoStep.Failed("로그인 요청 정보가 없습니다. 다시 시도하세요")
                return
            }
        }
        ssoPrefs.edit().clear().apply()
        _ssoStep.value = SsoStep.Busy
        scope.launch {
            try {
                handleSsoResult(
                    post("/api/auth/sso/exchange", JSONObject().put("code", code).put("code_verifier", verifier).put("redirect_uri", redirect))
                )
            } catch (e: AuthException) {
                _ssoStep.value = SsoStep.Failed(e.message ?: "로그인에 실패했습니다")
            }
        }
    }

    /** 기존 영상통화 아이디/비밀번호로 Begent 계정에 연결 */
    suspend fun linkExisting(userId: String, password: String) = link(JSONObject().put("mode", "existing").put("userId", userId).put("password", password))

    /** 새 영상통화 계정으로 시작 */
    suspend fun linkNew() = link(JSONObject().put("mode", "new"))

    fun cancelSso() {
        _ssoStep.value = SsoStep.Idle
    }

    private suspend fun link(body: JSONObject) {
        val step = _ssoStep.value as? SsoStep.NeedLink ?: throw AuthException("다시 로그인하세요")
        try {
            handleSsoResult(post("/api/auth/sso/link", body.put("linkToken", step.linkToken)))
        } catch (e: AuthException) {
            if (e.message?.contains("다시 로그인") == true) _ssoStep.value = SsoStep.Failed(e.message!!)
            throw e
        }
    }

    private fun handleSsoResult(json: JSONObject) {
        if (json.optBoolean("needLink")) {
            val profile = json.optJSONObject("profile") ?: JSONObject()
            _ssoStep.value = SsoStep.NeedLink(json.getString("linkToken"), profile.optString("name"), profile.optString("username"))
            return
        }
        val user = json.getJSONObject("user")
        val session = Session(json.getString("token"), user.getString("id"), user.getString("name"))
        prefs.session = session
        prefs.lastUserId = session.userId
        _session.value = session
        _ssoStep.value = SsoStep.Idle
        signaling.connect(session.token)
    }

    /** Begent 계정 관리(비밀번호·이메일 변경, 탈퇴) 화면 */
    suspend fun openAccountPage(activity: android.content.Context) {
        openInCustomTab(activity, android.net.Uri.parse(ssoConfig().accountUrl))
    }

    private fun openInCustomTab(activity: android.content.Context, uri: android.net.Uri) {
        val intent = androidx.browser.customtabs.CustomTabsIntent.Builder().setShowTitle(true).build()
        if (activity !is android.app.Activity) intent.intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            intent.launchUrl(activity, uri)
        } catch (e: android.content.ActivityNotFoundException) {
            throw AuthException("웹 브라우저가 없어 로그인 화면을 열 수 없습니다")
        }
    }

    private fun randomUrlSafe(bytes: Int): String {
        val b = ByteArray(bytes)
        java.security.SecureRandom().nextBytes(b)
        return android.util.Base64.encodeToString(b, B64_FLAGS)
    }

    private suspend fun post(path: String, body: JSONObject): JSONObject =
        request(Request.Builder().url(baseUrl + path).post(body.toString().toRequestBody(JSON)).build())

    /** 로그인 없이 부르는 API. 실패하면 AuthException */
    private suspend fun request(request: Request): JSONObject = withContext(Dispatchers.IO) {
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

    private fun clearSession() {
        prefs.session = null
        _session.value = null
    }

    companion object {
        private val JSON = "application/json; charset=utf-8".toMediaType()
        private const val B64_FLAGS = android.util.Base64.URL_SAFE or android.util.Base64.NO_PADDING or android.util.Base64.NO_WRAP
    }
}

package com.example.videocall.push

import android.content.Context
import android.util.Log
import com.example.videocall.auth.AuthRepository
import com.example.videocall.net.ApiClient
import com.example.videocall.signaling.ConnectionState
import com.example.videocall.signaling.SignalingClient
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import org.json.JSONObject

/**
 * FCM 기기 토큰을 서버에 등록한다. 서버는 토큰을 로그인 세션에 묶어 두므로 로그아웃하면 서버에서 함께 지워진다.
 * google-services.json 없이 빌드하면 Firebase 가 초기화되지 않아 [available] 이 false 이다.
 */
class PushRegistrar(
    context: Context,
    private val api: ApiClient,
    private val auth: AuthRepository,
    signaling: SignalingClient,
) {
    val available: Boolean = FirebaseApp.getApps(context).isNotEmpty()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mutex = Mutex()
    /** 등록을 마친 (세션 토큰, FCM 토큰) */
    private var registered: Pair<String, String>? = null

    init {
        if (!available) Log.w(TAG, "Firebase 미설정: 푸시 알림 없음 (app/google-services.json 필요)")
        scope.launch {
            signaling.state.collect { if (it is ConnectionState.Connected) register(null) }
        }
    }

    fun onNewToken(token: String) {
        scope.launch { register(token) }
    }

    private suspend fun register(newToken: String?) {
        if (!available) return
        mutex.withLock {
            val session = auth.session.value ?: return
            runCatching {
                val token = newToken ?: FirebaseMessaging.getInstance().token.await()
                if (registered == session.token to token) return
                api.post("/api/push/register", JSONObject().put("token", token).put("platform", "android"))
                registered = session.token to token
                Log.d(TAG, "푸시 토큰 등록 완료")
            }.onFailure { Log.w(TAG, "푸시 토큰 등록 실패: ${it.message}") }
        }
    }

    companion object {
        private const val TAG = "PushRegistrar"
    }
}
